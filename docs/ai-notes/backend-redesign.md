# Backend redesign: design and work plan (issue #8)

Maintained by the AI. **Built (2026-11-25), except for production. The sections down to the work plan are the first design: where [Decisions](#decisions-2026-11-23) and the table of issue #10 differ, those win.** Spec changes it needs: [spec-questions.md](spec-questions.md).

## Scope
Issue #8: move the platform to Cloudflare, one Postgres, and a provider-agnostic node pool with gVisor. The Lean dependency pipeline (dependency cache, any Mathlib) is a later issue; this work must not block it.

## Components

| Component | Runs on | Task | Can reach |
|---|---|---|---|
| Web app Worker | Cloudflare | pages, `/api/v1`, trading engine; cron: outbox, due markets, mail, pruning | Postgres role `app`, R2 evidence (read), verification Worker (service binding) |
| Verification Worker | Cloudflare | queue, leases, metering, verdict rules; cron: lease expiry, autoscaler | Postgres role `verify`, R2, provider APIs |
| Fetcher | proposed: Cloudflare Container | copies a repository at a commit into R2 as a git bundle; runs no repository code | github.com, R2 |
| Executor (Rust) | pool node | leases a job, runs its steps in `runsc`, uploads results | verification Worker, R2 through presigned URLs, GHCR. No inbound port, no database, no cloud credentials |
| Postgres | one server | schemas `app` and `verify` | |
| R2 | Cloudflare | `snapshots/` and `evidence/`, both under a bucket lock | |

## Flow
1. The web app accepts a submission: it stores the row with its timestamp, reserves the most the run can cost from the submitter's quota, and writes a queue row in the same transaction. No quota left: the submission is refused.
2. The fetcher snapshots the repository. A repository that can't be copied ends the submission with a reason and releases the reservation.
3. An executor polls `POST /lease`. The Worker claims the oldest job that fits the node (`FOR UPDATE SKIP LOCKED`) and returns the job, presigned inputs and a lease token.
4. The executor heartbeats and runs each step in a fresh sandbox. A heartbeat answers `stop` when the job is cancelled or its budget is spent.
5. The executor uploads evidence and reports the step results with the lease token. The Worker checks hashes and sizes and computes the verdict itself; the executor doesn't.
6. The verdict, its cost and an outbox row commit in one transaction. The web app reads the outbox and calls `engine.ts`, so role `verify` has no write access to markets or the ledger. A service-binding call triggers this at once; cron is the fallback.

**Run once:** a finished run is final. Only failures on our side (expired lease, lost node) are retried, at most 3 times, then the submission stalls and raises an alarm.
**Fencing:** each lease has an increasing number. A report from an older lease is refused, so a late node can't overwrite a newer result.

## Isolation
- One `runsc` sandbox per step: no network, read-only image and inputs, a size-limited writable output, CPU, memory, pid and time limits. No bubblewrap, Landlock or Docker.
- The Lean verifier's steps: unpack, build and export the challenge, build and export the submission, comparator, then one per kernel. No submitted code runs in the checking steps.
- The sandbox sits behind a Rust trait (`Sandbox`: `runsc`, a fake for tests, microVMs later), as F-003 asks.
- **Consequence to accept:** nodes are shared and a verifier runs once. Someone who escapes gVisor controls that node and can forge results of the jobs it leases, until it is recycled. The limits on this are short-lived, per-job lease tokens, no stored credentials on nodes, and regular replacement of nodes.

## Contract
(First design; see the issue #10 table below for what it is now.) A verifier is a manifest, pinned by hash, naming its image digests and an ordered list of steps with inputs, outputs and limits. No expressions and no `for_each` yet; the Lean pipeline issue adds that. The manifest, lease API and result have JSON Schemas generated from one source and checked on both sides.

## Metering
An append-only `verify` usage ledger per account: grant, reservation, charge, release. Cost = node price × resources reserved × seconds. Top-up and pay-as-you-go are two policies on that ledger. No payments in this issue. It never touches the play-money ledger.

## Modules and subtasks

| Module | Subtasks | Needs |
|---|---|---|
| **M0 Risk spikes** | app on Workers against Hyperdrive (row locks, sign-in CPU); `runsc` with real Mathlib: time, memory, parallel `lean` | access |
| **M1 Database** | schemas and roles; queue, leases, outbox, usage ledger; migrations; per-request connections; tests that role `verify` can't touch markets | |
| **M2 Storage** | R2 store behind the existing store interface; presigned URLs; bucket lock; evidence moves out of Postgres | |
| **M3 Fetcher** | port `snapshots/git.ts`; asynchronous snapshot states in API and UI | M1, M2 |
| **M4 Contract** | manifest, lease and result schemas; TypeScript and Rust types; contract tests | |
| **M5 Verification Worker** | lease, heartbeat and report routes; verdict rules; retries; quota; alarms; cron | M1, M2, M4 |
| **M6 Executor** | lease loop; `Sandbox` trait with `runsc` and fake; image cache; evidence upload; hostile-verifier tests; node installer | M4 |
| **M7 Lean verifier** | split `verifier.sh` into steps; remove the jails; port the attack suite; comparator without kernels | M4, M6 |
| **M8 Web app on Workers** | vinext; replace process-bound code (file reads, child processes, runtime code generation, pools); cron handlers | M1 |
| **M9 Pool** | node image; OpenTofu for baseline nodes; autoscaler with an AWS provider | M5, M6 |
| **M10 CI and previews** | Workers Builds, preview environments, staging deploy, end-to-end smoke test | M5, M8 |
| **M11 Cutover** | delete the Rust API, SQLite, AWS adapter, compose and Traefik files; update notes, seed and diagrams | all |

**Order:** M0; then M1, M2 and M4; then M5, M6 and M8 side by side; then M3 and M7; then M9, M10 and M11. First milestone: the fake verifier end to end on a Cloudflare dev instance with one node.

## Recorded choices this replaces (needs the humans' OK)
Runner as a separate service with SQLite and its own HTTP API; one EC2 VM per run; the two-run rule; snapshots on S3 with Object Lock; Postgres in compose; Traefik; one long-running verification worker. Kept: Next.js, Drizzle, `pg`, Better Auth, Rust on the nodes, OpenTofu, GHCR.

## Checked facts (2026-11-23)
- Workers: 64 MiB bundle and 128 MB memory on all plans; CPU per request 10 ms on Free, up to 5 min on Paid. Free is too little for server-rendered pages and password hashing.
- A Worker can't run the `git` child processes the snapshots use.
- Cloudflare's docs now recommend vinext over OpenNext for new Next.js apps. Issue #8 says OpenNext.
- R2 bucket locks allow indefinite retention per prefix.
- The Cloudflare MCP sees two accounts. R2 calls return 403 in both; Hyperdrive calls work in Yannick's and return 403 in Ben's.

## Decisions (2026-11-23)
- **M7 (Lean verifier, issue #10) is out of scope,** and so is who fetches repositories (M3); both go to the coming Lean verifier issue. Milestones end with the fake verifier. Until then, the snapshot code stays behind its interface.
- **Cloudflare:** Yannick's account (proofexchange.org). Workers Paid only if a measurement on Free shows it's needed.
- **Postgres:** the teammate's VPS is production.
- **Cutover:** start fresh, delete the old stack, close #9 (confirmed).
- **Tests** aren't named after criteria, and cover more than the criteria. (`AGENTS.md` still says otherwise; it is read-only for the AI.)
- **Framework: vinext** (Yannick's preference, Cloudflare's recommendation), instead of issue #8's OpenNext. Probe on 2026-11-23 with vinext 1.4.6, a throwaway copy, `vite preview` (local Workers runtime) and a real Postgres, without Hyperdrive:
  - `vinext check`: 15 of 15 supported. Pages, API, 404, redirects, KaTeX, database reads and password sign-in work.
  - Must change in our code: remove `output: 'standalone'`; no random bytes at module scope (`better-auth.ts`); no file read for the domain list; a database pool and auth instance per request (the global pool failed with "canceled this request"; `cacheForRequest` from `vinext/cache` fixed it); precompiled ajv validators; `version.ts` start time (reads 1970).
  - Not tested: browser behaviour (hydration, navigation), trades, `vinext` dev server (issue #2813 reports Better Auth hangs there, workaround known), Hyperdrive, CPU on the real platform.
  - Deploy with `vinext-cloudflare deploy` (gradual rollout), not a plain deploy (vinext issue #3623: empty 503s during rollouts).
  - Pin versions: the generated setup uses `@cloudflare/vite-plugin` 2.0 release candidate and Vite 8. Fallback is OpenNext; keep vinext-only imports in one module so that stays cheap.
- **Quota instead of a time limit (Yannick):** no full reservation and no job time limit; a job runs until the submitter's quota is spent. Replaces Flow step 1's reservation and the sandbox time limit.
  - A node prepays short slices: 2 minutes at a time, renewed every minute. The lease is valid until `paid_until`, and the node kills the job at that moment even without contact to the Worker. Unused time is refunded, so a wallet never goes negative, also with several jobs at once.
  - Starting needs one slice. Out of quota: `couldnt_finish` / `quota_exhausted`, the time used stays charged. Failures on our side are refunded in full.
  - Pay-as-you-go always has a credit limit, since nothing else stops a hanging job. The platform cap blocks new jobs, not running ones.
  - A node's maximum age only stops it from leasing new jobs.
- **Environments:** two Postgres instances (prod, dev). Cloudflare Previews share whatever Hyperdrive config they name, don't run cron, and their service bindings call the bound Worker's *production* deployment. So dev gets its own pair of Workers, and previews hang off the dev pair, never off prod. A branch with a migration gets its own database on the dev instance and its own Hyperdrive config.
- **Database route:** Tunnel and Workers VPC (beta, free on all plans), TLS with `verify_full`; Hyperdrive query caching off.
- **Postgres setup (2026-11-23):** [infra/postgres](../../infra/postgres/README.md) on Benedict's VPS: Postgres 19.0, dev and prod as two compose services, one cloudflared per tunnel, our own CA for `pg-dev.internal` and `pg-prod.internal`, logins `migrator`, `app`, `verify`. Replaces Postgres in `platform/docker-compose.prod.yml`; qedmarket.com is taken down.

- **Confirmed:** scale to zero on AWS; $1.00 free per account and month, $80 monthly platform cap; no production merge before the Lean verifier issue is done.

- **AWS access** comes from the same teammate as the VPS (paid plan, limited credentials; needed for M9).
- **Workers Paid is needed:** measured CPU without any database work is a median of 11 ms, p99 177 ms; Free allows 10 ms.

## Cloudflare resources made by hand (2026-11-23)
None of these is in code yet; OpenTofu should import dev and then create prod from the same module. Account `2471e795…` unless noted.

| Resource | dev | prod |
|---|---|---|
| Tunnel | `pg-dev`, ingress `pg-dev.proofexchange.org` | `pg-prod`, no ingress |
| CA certificate for Postgres | `proofexchange-postgres-ca` (shared) | same |
| Workers VPC service | `proofexchange-pg-dev`, `verify_full` | none |
| Hyperdrive, no caching, 10 connections | `proofexchange-dev-app`, `proofexchange-dev-verify` | none |
| R2 bucket and key | `proofexchange-dev`, key for its objects only | none |
| Access | app "proofexchange dev" (members, agent token), app "proofexchange pg-dev" (owner, agent token), app "proofexchange verify-dev" (service token of the nodes) | none |
| Service token | `proofexchange dev agent`, 30 days from 2026-11-23 | none |
| DNS | `pg-dev.proofexchange.org` | none |
| Secrets on Workers | `BETTER_AUTH_SECRET`; `LEASE_SECRET`, `R2_*` | none |

In code: the Workers with their bindings and cron (`platform/cloudflare.config.ts`, `wrangler.verify.jsonc`), migrations and roles, Postgres (`infra/postgres`), AWS network and permissions (`infra/aws`; the budget was made by hand).

**Migrations on dev:** `platform/scripts/dev-db.sh npm run db:migrate`, through `pg-dev.proofexchange.org` behind Access.

## Issue #10 against what is built (2026-11-24)
[#10](https://github.com/theproofnetwork/proofexchange.org/issues/10)'s runner part is done here (Yannick, 2026-11-23). The job language is the manifest in `platform/src/lib/contract`.

| #10 asks for | State |
|---|---|
| Fresh networkless sandbox per step, images by digest, declared inputs and outputs | done |
| Files, directories (`tree`) and JSON between steps | done; JSON has a size limit, but no schema per output |
| Entry points | `verify`, `check_challenge`; others can be in a manifest, nothing calls them yet (`build_deps`) |
| Fan-out with dependencies, up to a maximum | done (`forEach`) |
| Sources requested by a networkless step | done (`fetches`): part of the run, not an entry point. Fetch nodes copy them, the lock has each one's digest |
| Growing archives | done (`grows`): the key comes from everything the step can read; one job at a time adds; old versions and idle archives are deleted |
| Caching whole results | not built; `complete` archives cover the Lean verifier |
| Checks report accept, reject, decline, fault; all must accept | done, by result file |
| Untrusted steps can't accept; limits never reject | done |
| Resource groups with a minimum and a default | done; the user's choice isn't in the API yet |
| Parallel steps | groups run in parallel; within a group one after another |
| Evidence outputs | done (`evidence`), hashes in the evidence record |
| Parameters per market (axioms) | dropped; a challenge has its verifier's own fields, axioms stay fixed |
| Image mirroring, unpacking in a sandbox | done: fetch nodes copy images into R2, every node unpacks in gVisor |
| A killed step saves what it finished | done: dependencies and the submission's own build are archives. A step is told (SIGTERM) before the quota is used up and saves; the run ends as `quota_exhausted`, and resubmitting goes on from there (Yannick: no waiting runs, no effect on markets) |
| Unpacked inputs on a node | kept by hash while there is room (`executor/src/cache.rs`), read-only; an archive a job extends is always its own copy |
| Reusing finished steps | done: the results of a group without checks, evidence and archives are reused for 24 h after use, 48 h after they were made, found by a hash of everything its steps read (`groupKey`). Looked up when the job would be leased |

**A challenge is checked before its first market:** `POST /markets` answers 503 `challenge_being_checked` until the verifier's `check_challenge` has passed, then 422 `challenge_invalid` or the market. The creator pays. The challenge's export is fixed from then on; it is an input of every submission's run.

**Measured on a laptop (2 of 12 CPUs, gVisor `systrap`, rootless):** Lake's plan of a Mathlib import 13 s; 17 Batteries modules 52 s; 43 Mathlib modules 212 s; a complete archive 0 to 5 s; building a submission on them 19 s; each check 2 to 4 s. Without gVisor and with 12 CPUs: 12 s, 40 s. `import Mathlib.Tactic.Linarith` (with ProofWidgets) builds and passes outside gVisor: 14 minutes, 1 GB of archives. A full Mathlib would take about 10 hours at 2 CPUs in gVisor, so it needs a larger machine once per release, and more than the 5 GB of one upload.

## Open questions
- Who pays for shared dependency builds. Today: whoever triggers one, in full. Yannick's idea: give it back as others use it, to the same balance, never more than it cost.
- Where mirrored images live.
