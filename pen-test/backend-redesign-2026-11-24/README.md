# `backend-redesign` branch test, 2026-11-24 (PR #11 at `a27d4c1`)

Three Claude Sonnet 5.5 testers tested the unmerged branch locally, about 03:50–04:30 UTC, each in its own worktree. Max asked for "testable stuff, without spending money".
- Nothing called AWS, Cloudflare, GitHub Actions or any other cloud API. This machine has no cloud credentials, and `tofu`, `aws`, `wrangler deploy` and `gh` were off limits.
- The autoscaler was tested with fakes only.
- The coordinator scanned the branch diff for credentials (AWS, GitHub, Anthropic, Resend, Tailscale, Cloudflare, private keys) and found none. The testers found none either.

| Report | Area | Tests | Findings |
|---|---|---|---|
| [executor.md](executor.md) (`BE`) | `executor/`: gVisor sandbox, fetch mode, lease and report protocol | build, fmt and clippy clean. Unit 16 (1 fails under umask 0002); sandbox 17/17, fetch 6/6, job 19/19 and umask 1/1, all as root | 1 high, 3 medium, 4 low, 2 info |
| [platform.md](platform.md) (`BP`) | `platform/`: verification Worker, compute queue, fetch queue, challenge check, snapshots, autoscaler | typecheck, lint and build pass. Unit 264/264; integration 251 passed, 10 skipped (the old runner); `wrangler dev --local` | 0 high, 4 medium, 6 low, 4 info |
| [lean-v2.md](lean-v2.md) (`BL`) | `verifiers/lean-v2/`, `contract/`, CI workflows, `infra/` | `test_verifier.py` 26/26 (in bubblewrap, not gVisor; no Mathlib); contract examples validate; schemas regenerate byte for byte | 1 high, 4 medium, 6 low, 3 info |

## Most important
1. **BE-01, high: a step can write past its disk limit.** `files::usage` (`executor/src/files.rs:77`) skips directories it can't read (`let Ok(entries) = fs::read_dir(&d) else { continue }`). Nesting directories deeper than PATH_MAX hides their files. 200 MB was written against an 8 MB limit, and the step ended "exit 0".
2. **BL-1, high: proofs with many imports can't be verified.**
   - The executor reads JSON outputs only up to `MAX_JSON_BYTES = 256_000` (`executor/src/job.rs:28`), while the contract allows `1_000_000` (`platform/src/lib/contract/index.ts:108`).
   - The Lean `plan.items` list reaches 262,815 bytes at about 2,500 imported modules. That's measured on synthetic packages, since no Mathlib was built.
3. **BP-01, medium: a job that kills its node costs the account nothing.** `expire()` refunds a lost job in full every time, and the first `failed` is refunded in full whatever it ran. Reproduced: 4 × 30 minutes, wallet unchanged. The platform still pays for the machine.
4. **BL-2, medium: a challenge can be a trap nobody can win.** `check_challenge` never runs a kernel. A challenge that plants an ill-typed definition (`skipKernelTC`) passes the check, and honest submissions are then rejected as `kernel_rejected`. Reproduced.
5. **BL-5 and BP-03, medium: spend isn't capped where it matters.**
   - The AWS budget only denies `RunInstances`, on actual cost that AWS reports hours late, so running machines keep going.
   - Nothing caps how many machines the scaler starts.
   - Fetches are free, apart from a per-account concurrency limit, and failed ones re-queue after 60 s. One account could keep the fetch machine up and use the shared $80 monthly cap.
6. **BP-04, medium: one bad row stops the whole minute tick.** That tick runs expire, `settleDue`, the scaler with its cost booking, and the archive clean-up, and it stays stopped. Reproduced on `wrangler dev --local`.
7. **BP-02, medium: "github.com only" is gone for fetch nodes.** `Sources` and `FetchLease` accept any https host, including `127.0.0.1`, `localhost`, `169.254.169.254` and `github.com.evil.com`. Only the executor's nft allowlist is left as a guard. `architecture.md:128` still says github.com only.
8. **BE-02, medium: paid time doesn't cover download, unpack, image pull or upload.** With 1 s paid and the lease lost at 0.1 s, the job ran 9 s. The cap is 3,600 s per input, with no limit on the number of inputs.

Also:
- BL-3: kernel-limit declines only match messages starting with `(kernel)`.
- BL-4: archives over the 100 GB cap aren't evicted for 3 days.
- BE-04: huge lease limits panic the executor.
- BE-06: rootless development doesn't work on Ubuntu 24.04.
- BE-07: a node-side firewall problem shows up as `repository_unreachable`.
- BP-08: a stalled challenge check re-queues on every request.
- BP-09: `.wrangler/state` and `__pycache__` are committed. Nothing sensitive is in them.

## What held
- **Executor:**
  - in fetch mode, only the one allowed IP on port 443 was reachable, tested against a fake internet in a private namespace;
  - no sandbox escape;
  - symlinks, hard links, setuid bits and hostile tars were refused;
  - Worker responses are capped at 10 MB;
  - no token is logged.
- **Platform:**
  - a market can't be created on an unchecked or failed challenge when the verifier has `check_challenge`, and concurrent callers share one check run;
  - the Worker config has no remote bindings.
- **Lean v2:** the contract examples and the manifest validate, and the checks on the verdict logic that came back negative are listed in `lean-v2.md`.

## Earlier findings on this branch
- **Addressed:** the settle job. The web Worker runs `settleDue` every minute, though BP-04 can stop that tick.
- **Still present:**
  - the idempotency header;
  - quotes on closed markets;
  - KaTeX without `maxSize` (only the version was bumped);
  - five unrouted handlers.
- **Runner-era findings:** mostly fixed or moot with the executor. The disk-quota and paid-time concerns carry over (BE-01, BE-02).
- **Verifier code-review items** V1–V13 and D4–D6 are mapped in `lean-v2.md`.

## Not tested
- A real `import Mathlib`, and published images (none exist yet).
- Real R2, which is assumed to enforce the presigned checksum and no-overwrite.
- Real EC2.
- A real fetch from github.com through the executor.
- The executor and platform running together.
