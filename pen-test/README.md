# Pen-test findings

Security reviews of the proof runner (`runner/`, F-003) and how it uses the Lean verifier (`verifiers/lean/`, F-004). The interface to the platform is the runner's HTTP API and its published schemas.

| Date | Report | Tester | Base commit |
|---|---|---|---|
| 2026-11-21 | [2026-11-21-runner-fable.md](2026-11-21-runner-fable.md) | Claude Fable 5.2 agent | `58aac5e` (runner code unchanged in `7f0f841`) |
| 2026-11-21 | [2026-11-21-runner-opus.md](2026-11-21-runner-opus.md) | Claude Opus 5.5 agent, independent of the Fable run | `58aac5e` (runner code unchanged in `7f0f841`) |

The maintainers' answers to the Fable report are in [REPLIES.md](REPLIES.md). The Opus report hasn't been answered yet.

## Assumptions for all reports
- The Lean verifier itself (leanvfy-derived scripts by real-yfprojects: fetch, git-jail, sandboxed build/export, comparator, toolchain lock) is assumed to be as safe as it claims. The tests target misuse around it, not Lean's kernel or the comparator's internals.
- The attacker is an untrusted, profit-seeking submitter or market creator. The platform is trusted.
- All attacks ran locally on a dev machine. No cloud accounts, no attack traffic to third-party hosts.

## Combined findings (2026-11-21)
Neither tester found a way to get a pass without a genuine proof at the tested commit. The "Found by" column shows which run reported each issue: F = Fable, O = Opus, T = a separate functional test run.

Both reports tested `58aac5e`. Since then the AWS adapter and the Lean verifier's image and entrypoint have landed, and some findings were fixed (see [REPLIES.md](REPLIES.md)). The "Status" column records what REPLIES.md says; nobody has re-tested any row yet. Line numbers refer to `58aac5e`.

| # | Finding | Where | Severity | Found by | Status |
|---|---|---|---|---|---|
| 1 | Runner trusts anything in `/out`. A verdict written during `prepare` is accepted, and symlinks are resolved on the host. It becomes a false pass once untrusted code can write to `/out`. | `run.rs:378,428`, `adapters/docker.rs:320-334` | High | O | open, not yet answered |
| 2 | A named pipe or a `/dev/zero` symlink as the verdict hangs the runner or kills it for running out of memory, freezing all verification | `adapters/docker.rs:322-326`, `run.rs:335-341` | High | O | open, not yet answered |
| 3 | Machines survive a runner crash or restart, and the interrupted run reports a cost of 0 (AC8 not met) | `adapters/docker.rs:220-224`, `service.rs:107-118` | High | O, T | open, not yet answered |
| 4 | leanvfy's bwrap sandbox can't start under the runner's `docker run` flags (only `--privileged` works), and `check`'s read-only `/work` blocks `.lake` | `docker_commands.rs:26-72` | High | O | open, not yet answered; the Lean image now ships its own `bwrap` wrapper, re-test needed |
| 5 | Repo URLs may point at internal hosts and the metadata service (SSRF), and `prepare` has unrestricted network access | `contract.rs:88`, `docker_commands.rs` | Medium | F, O | fixed per REPLIES.md (runner allows only public hosts on port 443; the AWS adapter blocks `169.254.0.0/16`) |
| 6 | A run can cost more than the announced `maxCostCents` (AC14) | `run.rs:71-99, 325-372` | Medium (O), Low (F) | F, O, T | fixed for AWS per REPLIES.md (the maximum now covers boot and teardown); Opus's `prepare`-deadline variant not yet answered |
| 7 | No process limit and no disk quota in the Docker adapter (fork bomb, filling the disk); the advertised 150 GB isn't enforced | `docker_commands.rs:43-69` | Medium (F), Low (O) | F, O | processes: fixed per REPLIES.md (`--pids-limit 4096`); disk: accepted for Docker, which is dev-only, with per-run disks on AWS |
| 8 | Verifier exit code 125 is treated as an infrastructure error and retried, instead of `verifier_error` | `adapters/docker.rs:306` | Medium | O, T | open, not yet answered |
| 9 | Unicode theorem and module names are allowed, so a homoglyph can point at a trivial theorem, and a valid proof can fail leanvfy's name check | `contract.rs:102` | Medium | O | open, not yet answered |
| 10 | Evidence tampering: the container can overwrite the runner's own log, and logs have no size cap | `adapters/docker.rs:327-328` | Medium | O | open, not yet answered |
| 11 | A run's status can flip from `infrastructure_error` to `finished` | `store.rs:170` | Low | O | open, not yet answered |
| 12 | A machine id is lost when destroying the machine fails | `adapters/docker.rs:204` | Low | O | open, not yet answered |
| 13 | 413, 404 and 405 responses carry no stable error code (AC11) | API | Low | O, T | open, not yet answered |

### Spec and architecture gaps both testers raised
- **The Lean verifier had no entrypoint or Dockerfile at the tested commit.** *They exist now, and REPLIES.md reviews them: the axioms are fixed in the image, and `lakefile.lean` is refused.* Whatever turns a job into the theorem, modules and allowed axioms is the most likely place for a false pass. Those values must come from the locator and constants, never from repository content, and the code needs a review once it's written.
- **Trust in what the verifier reports is undocumented.** The runner trusts the verifier image digest and the verifier's own `sources.json` without checking either. The platform must guarantee the digest is the market's pinned verifier. This should be written down.
- **The Docker adapter is a host-takeover path in production.** `allow_unisolated` is the only guard against running untrusted jobs on it. *Fixed per REPLIES.md:* release builds now refuse the Docker adapter. The image-trust and `sources.json` points are now documented as platform rules.

Gaps only the Opus run raised:
- **The verifier contract is silent on `/out`:** it should say that `/out` is emptied before each step and that the verdict must come from `check`.
- **Container privileges aren't specified.**
- **"Git hosts only" has no host list.**
- **Nobody is assigned to compute the locator's sha256.**
- **Challenges aren't validated when a market is created.**
- **The market should show the exact statement that is checked.**
- **There is no per-user quota against denial of service.**

### Not tested yet
- the Lean verifier end to end: the image now exists but builds Mathlib for hours;
- the AWS adapter and real per-VM isolation;
- Mathlib-heavy cases.
