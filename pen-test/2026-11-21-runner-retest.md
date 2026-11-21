# Runner re-test against the fixes, 2026-11-21

Both pen-testers merged `main` at `8dd7ce4` into their branches, rebuilt, and re-ran all their proofs of concept. They had read [REPLIES.md](REPLIES.md) first. The later commit `4d6a2c4`, which adds the jail permissions for AWS, was **not** part of this re-test.

## Fable report ([2026-11-21-runner-fable.md](2026-11-21-runner-fable.md))

| Finding | Re-test result |
|---|---|
| M1: no process limit | **Fixed, verified.** `--pids-limit 4096` is on both steps. The regression test `pids_limit_is_enforced` passes, and a live run under the runner's own flags capped 6,000 forks at 4095/4096. |
| M2: no disk quota | **Still open on Docker, accepted.** `writable_mounts_have_a_size_cap` still fails. On AWS a per-run 150 GB gp3 volume with `delete_on_termination` bounds it (seen in `aws_sdk.rs`). |
| M3: internal and metadata repo URLs | **Fixed for literal addresses, but the runner's check can be bypassed by DNS.** IP literals, `localhost`, internal suffixes, `user@` URLs, ports other than 443, `http://` and trailing dots are refused. Public names that *resolve* to internal addresses still pass, e.g. `https://169.254.169.254.nip.io`, `https://10.0.0.1.nip.io`, `https://127.0.0.1.sslip.io`, because the runner checks the name, never the resolved address. **Contained on AWS** by the first line of defence: during `prepare`, traffic is only TCP 443 to GitHub's ranges (not even DNS), link-local traffic is dropped before any step (fail-closed), and there's IMDSv2 with hop limit 1 and no IAM role. Suggestion: resolve the name and check the address, or describe the runner check as name-only. |
| L1: cost above `maxCostCents` | **Fixed by design on AWS.** Minor leftover: if the teardown *wait* exceeds the 20-minute allowance, the reported cost could exceed the maximum on paper. AWS stops billing at termination, so no real overspend. |
| Gap 1: Lean input handling | **Holds.** The axioms are fixed in the image. `THEOREM` and `CHALLENGE_MODULE` come from the platform's challenge. A pass needs the Lean kernel, nanoda and eink0rn to accept, plus the comparator. `lakefile.lean` is refused, and a different Mathlib gives `mathlib_mismatch`. |
| Gap 2 and 3 | Accepted and documented as platform rules. Unchanged. |
| Gap 4: `allow_unisolated` | **Fixed, verified.** A real `--release` binary refuses `RUNNER_PROVIDER=docker`, even with `RUNNER_ALLOW_UNISOLATED=1`. |

**AWS adapter, code review only:** no new vulnerability.
- Isolation is `Isolation::Vm`. SSH is limited to a configured address range, with a key per machine.
- Outgoing traffic is open only during boot and the trusted image pull, HTTPS to GitHub only during `prepare`, and nothing during `check`.
- No IAM role; IMDSv2 required; instances terminate on shutdown, are tagged for the sweeper, and are abandoned if anything fails.
- Open functional question: `prepare` gets no DNS (port 53), so name resolution during fetching needs a live test.

## Opus report ([2026-11-21-runner-opus.md](2026-11-21-runner-opus.md))

| Finding | Re-test result |
|---|---|
| H1: trusted `/out` | **Still open in the runner** (Docker and AWS): it accepts a pass written by `prepare` and follows symlinks. **Not reachable end to end** with the real `verifiers/lean/verifier.sh`: its jails never mount `/out`, and `prepare` writes only `sources.json`. It's a gap in the second line of defence, not a path to YES without a proof today. |
| H2: blocking reads hang or kill the runner | **Still open,** on Docker and AWS. The AWS `read()` uses `head -c 1000000 <file>` with no timeout, so a named pipe blocks the run. `/dev/zero` is capped at 1 MB on AWS but still kills the Docker runner (out of memory). Not reachable through the real Lean verifier. |
| H3: machines survive a crash | **Partly fixed for AWS.** The adapter lists and destroys machines by tag, so a restart's sweep finds orphans. Leftover: an instance has no self-terminate or maximum lifetime of its own, so it leaks if the runner never restarts. Docker is unchanged. |
| H4: leanvfy's sandbox under the runner's flags | **Still open at `8dd7ce4`.** Only the extra flags in `verifiers/lean/test/lib.sh` (`--cap-add SYS_ADMIN` plus unconfined seccomp, AppArmor and systempaths) let the jail self-test pass. Without them a correct proof ends as `couldnt_finish`, never as a false pass. **Addressed in `4d6a2c4`** for AWS and the re-run script, with explicit capabilities and no `--privileged`; not re-tested yet. |
| M1: SSRF | **Changed, still bypassable by DNS** (same as Fable M3): `localtest.me`, `*.nip.io`, `*.sslip.io` and cluster names like `.svc` and `.prod` pass. `ssrf-dns-bypass.sh` drives the real `fetch-repo.sh` to a canary on loopback port 443. Mitigated on AWS by the network rules. |
| M2: cost above maximum | **Still open:** on AWS, an image pull of up to 30 minutes runs before the step timeout, and `prepare` gets the full limit after boot. Measured 153 against 150 cents on AWS, and 124 against 120 in the AC14 case. |
| M3: exit code 125 | Still open, unchanged. |
| M4: Unicode names | **Still open.** The comparator compares the full statement, so a homoglyph *theorem* name only selects a different theorem, which the market creator chooses; the platform must show the exact checked statement. A non-ASCII *module* passes the runner but fails leanvfy's ASCII check, so a valid proof ends as `couldnt_finish`. |
| M5: evidence tampering | **Still open, plus a new AWS-specific way in.** `read_output` frames logs as `name NUL content NUL`, so NUL bytes inside a build log can inject fake entries such as a forged `runner/check.log`. That's reachable if Lean or Lake output can contain NUL. Also unchanged: log-name collisions, and no total log size cap. |
| L1: status flip | Still open, unchanged. |
| L2: Docker hardening | **Partly fixed:** process limit added, and release builds refuse Docker. Still no `--cap-drop`, `no-new-privileges` or `--read-only`; `/work` is a host bind mount without a disk cap. |
| L3: machine id lost when destroy fails | Docker unchanged. AWS is not affected, since it recovers machines by tag. |
| L4: AC11 error shape | Still open, unchanged (plain-text 413). |

**Net:** neither tester found a way to YES without a proof at `8dd7ce4`. The biggest remaining risks:
- **H4,** now addressed in `4d6a2c4` but not re-tested;
- **availability and cost:** H2, the H3 leftover, M2;
- **correctness holes the platform must close:** the DNS bypass, showing the exact statement, and ASCII-only module names.
