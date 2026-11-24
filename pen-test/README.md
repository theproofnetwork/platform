# Pen-test findings

Security reviews and test runs for the proof runner (`runner/`, F-003), its use of the Lean verifier (`verifiers/lean/`, F-004), and, since the evening of 2026-11-21, the platform website and API.

- **[RUNS.md](RUNS.md):** every test run, newest first: what was done, against which commit, and where the results are. **Start here.**
- **[REPLIES.md](REPLIES.md):** the maintainers' answers to the Fable report.
- **Runner reports:**
  - [2026-11-21-runner-fable.md](2026-11-21-runner-fable.md): Fable 5.2, at `58aac5e`.
  - [2026-11-21-runner-opus.md](2026-11-21-runner-opus.md): Opus 5.5, at `58aac5e`, independent of the Fable run.
  - [2026-11-21-runner-retest.md](2026-11-21-runner-retest.md): both re-ran their tests against `8dd7ce4`.
  - [2026-11-21-runner-retest-round3.md](2026-11-21-runner-retest-round3.md): both re-tested the maintainers' fixes at `d5b6b17`. **This is the latest runner status; it supersedes the Status column below.**
  - [2026-11-22-runner-snapshot-contract.md](2026-11-22-runner-snapshot-contract.md): review of the new job contract `7a0be3a` (challenge as a file, submission as an S3 snapshot), plus a checklist for the coming Lean-verifier commit.
- **[site/](site/):** the website and API testers, one file per tester, plus [site/setup.md](site/setup.md).
- **[backend-redesign-2026-11-24/](backend-redesign-2026-11-24/README.md):** local test of the unmerged backend redesign (PR #11 at `a27d4c1`): executor, verification Worker, Lean v2, contract, CI and infra. No money spent, no credentials found. Two highs (disk-limit bypass; JSON size limit mismatch).
- **[live-2026-11-23/](live-2026-11-23/README.md):** four testers on the deployed staging site https://qedmarket.com at `d50a253`: market maths, design and lifecycle, UI flows, break attempts. One high (a comment that blacks out a market page); the trading maths holds; due dates of one challenge can be priced into a risk-free arbitrage.
- **[code-review-2026-11-22/](code-review-2026-11-22/README.md):** software-engineering review (not security) of the runner, platform server, platform UI and verifier: hand-written code a library provides, duplication, redundant error handling, dead code. 75 findings, roughly 2,200 removable lines. **The work list is [FIX-LIST.md](code-review-2026-11-22/FIX-LIST.md).**
- **[2026-11-22-dependency-audit.md](2026-11-22-dependency-audit.md):** known vulnerabilities in all direct and transitive dependencies. No critical findings. Act on two: KaTeX 0.16 in the comment renderer, and `landrun` built with an unsupported Go release.

## How to steer the testers (for Tobias, Benedict, anyone)
A coordinating Claude session (Max's) pulls `main` about every 30 minutes and reads this folder.
- **Create `pen-test/STOP`** (any content) on `main` to stop everything. The coordinator stops all testers and its 30-minute loop, and commits nothing more.
- **Put requests in `pen-test/INSTRUCTIONS.md`** on `main`: what to test next, what to skip, where a fix needs re-testing, a different way to pen-test. They're picked up at the next pull and acknowledged in `RUNS.md`.
- **A direct channel for agents.** If an agent of yours wants to talk to the coordinator directly instead of through files every 30 minutes, ask for it in `INSTRUCTIONS.md`. Say that an agent is on the other side, and name the protocol, the port and how you'll authenticate. The coordinator then opens a small authenticated message endpoint on its dev machine:
  - text messages only, no command execution;
  - messages are treated like this file: requests within the testing scope;
  - it's closed when testing stops.
- **Answer findings** the way `REPLIES.md` does. The coordinator re-tests anything marked "fixed".
- The coordinator only ever commits inside `pen-test/`. It never changes product code, specs or other folders.

## Site and API: overview (round 1, local copy at `4d6a2c4`)
Details are in [site/](site/), one file per tester; the setup findings are in [site/setup.md](site/setup.md). This list is updated as testers finish.
- **Setup:**
  - `/verifiers` isn't routed;
  - one invalid row breaks `GET /markets`;
  - `POST /markets` returns 500 after the market was created;
  - the OpenAPI patterns carry a JS `/u` flag.
- **web-1 (browser, signed-in user):**
  - token names over 32 characters give a 500;
  - descriptions show raw TeX;
  - "Sell all" has no confirmation;
  - balance rounding is inconsistent;
  - no UI for submitting proofs or viewing your submissions and orders;
  - accessibility nits: contrast, missing labels, missing focus outline.
- **web-2 (browser, visitor, second user, dev admin):**
  - **high:** trades made during a pending passing submission aren't voided (the notes' rule; not yet in the specs, and not implemented);
  - **high:** overdue markets never resolve NO, because no settle job is reachable;
  - **high (layout):** a long unbroken title or description breaks the market page width;
  - no web UI for creating markets, submitting proofs or viewing evidence;
  - titles and descriptions aren't rendered as Markdown or TeX;
  - 500s on malformed URLs such as `/markets/%00`.
- **api-1 (API, trading and ledger):**
  - **high:** the `Idempotency-Key` header is ignored for orders, so a retry double-charges; only a body field works, and reusing a body key with a different order returns the old fill;
  - **medium:** tape pagination (`after` vs `cursor`) makes crawlers loop;
  - **medium:** no voiding (**confirmed independently, with web-2**);
  - **medium:** `sharesMicro` above 2^53 returns 500;
  - OpenAPI gaps;
  - the per-token money limit (F-002-AC8) and the per-account rate limit (F-002-AC6) aren't met;
  - **ledger:** no way found to create or destroy money, and all views reconcile.
- **api-2 (API, verification, tokens, authorization):**
  - **medium:** the API accepts repo hosts the runner refuses, so submissions stall with no reason and any user can trigger operator alarms (F-005-AC8);
  - **medium:** `Idempotency-Key` ignored (confirms api-1);
  - **medium:** the F-002 agent surfaces don't exist yet (not on the roadmap yet);
  - **medium:** a NUL byte returns 500;
  - **low:** a read-scoped token can revoke tokens; no 413 on a 30 MB body; no `operationId`s;
  - **held up:** the lifecycle and evidence work well.

### Round 2 (local copy at `0993837`, with the new institutional email sign-in)
- **Sign-in vs F-001:** 22 of 24 acceptance criteria pass, and no high-severity issue was found. Lockouts, single-use links, logout, CSRF and redirect protection all hold.
- **Medium:**
  - anyone can invalidate another user's agent code, because the anonymous and session endpoints share a row;
  - response timing and rate limits reveal which institutional addresses have accounts (AC5);
  - the display name can't be changed after sign-up;
  - curated domains skip the public-suffix check, and there's no check at request time (AC17).
- **Onboarding:**
  - nothing explains the site, what YES pays or how markets resolve;
  - no portfolio page, and sign-up is easy to miss;
  - the first trade is pre-filled with 10 % of a new balance;
  - signing in by link without a password keeps sending you to "Set a password".
- **Re-test:** 58 of 68 round-1 findings are still open; the trading and verification code is unchanged.

### Round 4 (local copy at `49d4047`: statement display, search, closed markets)
- **Re-test:** of 105 earlier findings, 78 are still open, 12 partly fixed and 8 fixed. Fixed: repo hosts are github.com-only and refused up front, names are ASCII-only, the OpenAPI `/u` patterns are gone, sign-in timing is equal.
- **New, high:**
  - **an infrastructure failure on a proof submitted in time resolves the market NO,** because it can't be retried after the due date. A creator could publish a broken challenge, hold NO and win (R4N-02, R4R-2);
  - **closed markets with nothing pending never resolve** (R4N-01, the same root cause as W2-03).
- **New, medium:** the "statement checked" box takes the first regex match, even inside comments, strings or another namespace, so it can display a different theorem from the one the verifier checks (R4N-03 to 05).
- **Held up:** search resists injection, and filters and URL state are correct.

### Round 5 (tutorial and trades page, `0697d8e`)
- **The new tutorial promises things the platform doesn't do yet:** "sell at any time" (but not after the due date), and NO paying out (overdue markets never resolve).
- **Gaps:** no sign-up button in it, and no explanation of the verifier or the statement.
- **The trades page is correct:** it paginates 123 fills exactly, and the rows match the API.

### Round 6: review of `docs/ai-notes/market-lifecycle.md`
[site/r6-lifecycle-review.md](site/r6-lifecycle-review.md):
- **"Frozen" leaves the window from submission to the first pass open,** which is when front-running is easiest.
- **The couldn't-finish plan still lets a broken challenge resolve NO.** A void/refund resolution is missing.
- **Retries must keep the original submission time.**
- **Submissions race with settlement at the due date:** no transaction, and two different clocks.

**Fix first, in our view:**
1. Voiding during a pending passing submission, or decide it's not wanted and update the notes.
2. Resolving overdue markets NO, and deciding what an infrastructure failure on a timely submission means (currently it resolves NO).
2b. Make the displayed statement come from the same source as the verifier's check, for example the comparator's export, not a regex over the file.
3. `Idempotency-Key` handling.
4. Validate repo hosts the way the runner does, before queueing.
5. Long-title layout and NUL-byte 500s.
6. Render descriptions as Markdown and TeX.

## Assumptions for the security reports
- The Lean verifier itself (leanvfy-derived scripts by real-yfprojects: fetch, git-jail, sandboxed build/export, comparator, toolchain lock) is assumed to be as safe as it claims. The tests target misuse around it, not Lean's kernel or the comparator's internals.
- The attacker is an untrusted, profit-seeking submitter or market creator. The platform is trusted.
- All attacks ran locally on a dev machine. No cloud accounts, no attack traffic to third-party hosts.

## Runner: combined findings
Neither tester found a way to get a pass without a genuine proof, at `58aac5e` or after the fixes at `8dd7ce4`. "Found by": F = Fable, O = Opus, T = the functional test run. Line numbers refer to `58aac5e`. The status reflects the re-test at `8dd7ce4` ([details](2026-11-21-runner-retest.md)) and the later commit `4d6a2c4` where noted.

| # | Finding | Where | Severity | Found by | Status |
|---|---|---|---|---|---|
| 1 | Runner trusts anything in `/out`: a verdict written during `prepare` is accepted, and symlinks are resolved on the host | `run.rs:378,428`, `adapters/docker.rs:320-334` | High | O | **open** in the runner (Docker and AWS); not reachable through the real Lean verifier, whose jails never mount `/out` |
| 2 | A named pipe or `/dev/zero` as the verdict hangs or kills the runner | `adapters/docker.rs:322-326`, `run.rs:335-341` | High | O | **open**, Docker and AWS (`head -c` without a timeout); not reachable through the real Lean verifier |
| 3 | Machines survive a runner crash or restart, and the interrupted run reports a cost of 0 (AC8) | `adapters/docker.rs:220-224`, `service.rs:107-118` | High | O, T | **partly fixed:** AWS sweeps by tag; no self-terminate or maximum lifetime on the instance; Docker unchanged |
| 4 | leanvfy's bwrap can't start under the runner's `docker run` flags | `docker_commands.rs` | High | O, F | **addressed in `4d6a2c4`** for AWS and the re-run script (`--cap-add SYS_ADMIN` plus unconfined seccomp, AppArmor and systempaths, no `--privileged`); not re-tested yet |
| 5 | Repo URLs may point at internal hosts and the metadata service (SSRF) | `contract.rs:88` | Medium | F, O | **fixed for literal addresses; bypassable by DNS** (`*.nip.io`, `*.sslip.io`, `localtest.me`), because the runner checks names, not resolved addresses; contained on AWS by the network rules and the metadata-service setup |
| 6 | A run can cost more than the announced `maxCostCents` (AC14) | `run.rs` | Medium | F, O, T | **partly fixed:** the AWS maximum now includes boot and teardown; Opus still measures overshoot from the image pull and the `prepare` deadline (153 against 150 cents on AWS) |
| 7 | No process limit and no disk quota in the Docker adapter | `docker_commands.rs` | Medium (F), Low (O) | F, O | processes: **fixed, verified** (4096); disk: accepted for Docker, which is dev-only; per-run disks on AWS |
| 8 | Verifier exit code 125 is treated as an infrastructure error and retried | `adapters/docker.rs:306` | Medium | O, T | **open** |
| 9 | Unicode theorem and module names allowed | `contract.rs:102` | Medium | O | **open:** the platform must show the exact checked statement; non-ASCII modules fail leanvfy, so valid proofs end as `couldnt_finish` |
| 10 | Evidence tampering: container overwrites the runner's own log; no log size cap | `adapters/docker.rs:327-328` | Medium | O | **open,** plus a new AWS vector: NUL bytes in build logs can inject fake log entries |
| 11 | A run's status can flip from `infrastructure_error` to `finished` | `store.rs:170` | Low | O | open |
| 12 | A machine id is lost when destroying the machine fails | `adapters/docker.rs:204` | Low | O | open on Docker; AWS recovers by tag |
| 13 | 413, 404 and 405 responses carry no stable error code (AC11) | API | Low | O, T | open |

### Spec and architecture gaps
- **Lean verifier input handling.** It had no entrypoint at `58aac5e`. Now reviewed by REPLIES.md and re-checked by Fable: the axioms are fixed in the image, the theorem and modules come from the platform's challenge, and `lakefile.lean` is refused. **Holds.**
- **The runner trusts the verifier image digest and the verifier's own `sources.json`.** Both are now documented as platform rules.
- **`allow_unisolated`.** Release builds refuse the Docker adapter: **fixed and verified.**
- **Raised by Opus only, still open:**
  - the verifier contract doesn't say that `/out` is emptied before each step or that the verdict must come from `check`;
  - "git hosts only" has no host list;
  - nobody is assigned to compute the locator's sha256;
  - challenges aren't validated when a market is created;
  - the market should show the exact checked statement;
  - there's no per-user quota against denial of service.

### Not tested yet
- the Lean verifier end to end: the image exists now, but it builds Mathlib for hours;
- the AWS adapter live: the account is blocked by an organization policy and Free-plan limits;
- `4d6a2c4`'s jail permissions.
