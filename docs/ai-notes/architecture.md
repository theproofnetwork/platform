# Architecture

Maintained by the AI. Record the tech stack and each significant technical choice, with the reason.

## Principle: acceptodds plus Lean verification (2026-11-21)

**Decision (Tobias):** proofexchange is [acceptodds](https://github.com/PotentialHedge/acceptodds) (Benedict's play-money prediction market) plus Lean verification, and nothing else.

- Reference state: commit `ebd3033` (2026-11-12).
- acceptodds' `AGENTS.md` and `IMPLEMENTATION.md` explain the reasons behind its rules. They apply here unless this file says otherwise.

**Consequences:**

- **Same stack, same rules, same deployment.** Where acceptodds already answers a question, we take its answer and don't redesign it.
- **The only new architecture** is the verification service and its runner (sections below).
- **Spec requirements that acceptodds doesn't cover** are logged in [spec-questions.md](spec-questions.md#acceptodds-alignment-2026-11-21). Each one is either dropped from the spec or becomes a deliberate addition; neither is decided here.
- **Before copying code:** acceptodds has no license file, so get Benedict's written OK, or a license, first.

## Stack (from acceptodds)

| Layer                          | Choice                                                                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime                        | Node 26, TypeScript strict                                                                                                                                 |
| Framework                      | Next.js 16 (App Router, server-rendered), React 19, `output: 'standalone'`                                                                                 |
| Database                       | PostgreSQL 19 in its own container, no published port (acceptodds: 16, see Versions)                                                                                                     |
| Data access                    | Drizzle ORM + drizzle-kit, plain `pg` driver: real transactions, so `SELECT … FOR UPDATE` works                                                            |
| Market maker                   | LMSR, as in acceptodds' `lib/lmsr.ts`. A YES/NO market is a market with two outcomes. **One difference** (Tobias, 2026-11-21): every market gets the same fixed collateral, i.e. a constant `b`. **The market's creator pays it** (`b · ln 2`), not a house account, and gets back what the market maker has left at resolution. acceptodds instead derives `b` per market from the expected number of traders. As in acceptodds, `b` never changes after creation. |
| Auth                           | Better Auth with the API-key plugin (scopes `read`, `trade`, `admin`). Institution-email signup with codes. Agents sign in by a code mailed to the person. |
| Email                          | Resend                                                                                                                                                     |
| Validation and API description | Zod, one schema per boundary. OpenAPI 3.1 is generated from it, served at `/api/v1/openapi.json`, with docs at `/docs` (Scalar).                           |
| Agents                         | `/llms.txt`, `/agent/start`, `/agent/updates`, idempotency keys, stable error codes                                                                        |
| UI                             | Tailwind v4. A shared kit in `platform/src/components/ui/` built on Radix (`radix-ui`), so every control has the same look and correct keyboard, focus and screen-reader behaviour (2026-11-21). |
| Live prices                    | SWR polling                                                                                                                                                |
| Jobs and backups               | An `ops` sidecar: cron calls the app's job routes and runs a nightly `pg_dump`, kept 14 days                                                               |
| Tests                          | Vitest + fast-check (property-based), plus integration tests against a real Postgres                                                                       |
| Errors and uptime              | Sentry free tier; uptime check on `/healthz`, which checks the database                                                                                    |
| Edge                           | Cloudflare (Origin CA, no caching of `/api/*`) → Traefik (rate limit keyed on `Cf-Connecting-Ip`) → app                                                    |
| Deploy                         | Multi-stage Dockerfile, Docker Compose (`postgres`, `app`, `ops`). Migrations run as a separate step, never when the app starts.                           |

The rules that matter most are taken over unchanged:

- **One module writes market state** (`engine.ts`), and a trade is one transaction locked on the market row.
- **Money is stored as integer micro-units.**
- **The house is an account,** and a test checks that no play money is created or lost.
- **Settlement is an idempotent admin API call** carrying an evidence link.
- **The platform doesn't know what is traded.**
- **Every page works well on phones and desktops** ([platform.md](../specs/platform.md): "Excellent mobile and desktop support"). Pages are tested at both widths.

### Versions (checked 2026-11-21)

Tobias asked for the newest versions of what acceptodds uses. The rule:
- **The newest release within the same major version as acceptodds,** so its code and notes still apply.
- **A newer major version only where the step is low-risk.**

| Package | acceptodds | We use | Note |
|---|---|---|---|
| Node | 26 | 26.13 (LTS "Lithium") | |
| Next.js / eslint-config-next | 16.4.6 | 16.4.6 | already the newest |
| React | 19.3.0 | 19.3.1 | |
| PostgreSQL | 16 | **19** (19.0) | Tobias's choice. A new major version, but it only affects the database server; the app talks plain SQL. Update to 19.1 as soon as it's out. Since version 18, the official image expects its volume at `/var/lib/postgresql`, not `/var/lib/postgresql/data`. |
| drizzle-orm / drizzle-kit | 0.45.3 / 0.31.11 | 0.45.4 / 0.31.11 | |
| better-auth (+ api-key plugin) | 1.7.6 | 1.7.27 | |
| zod / zod-to-openapi | 4.6.5 / 9.1.0 | 4.6.7 / 9.1.0 | |
| Tailwind | 4 | 4.3.5 | |
| Vitest / fast-check | 5.0.3 / 4.10.2 | 5.1.1 / 4.10.3 | |
| Resend / SWR / pg | 6.31 / 2.5.1 / 8.23 | 6.39 / 2.5.1 / 8.23.1 | |
| TypeScript | 7 (native) for type checks, 6 for tools | same | the same split as acceptodds |
| ESLint | 9.39 | **stays on 9** | ESLint 10 exists, but Next.js's ESLint config still uses plugins (`eslint-plugin-import` 2.x, `eslint-plugin-react` 7.x) without confirmed ESLint 10 support |
| Prettier | 3.9.9 | 3.10.1 | |

### Search: Postgres full-text search (2026-11-21)

The home page's search is Postgres full-text search, as in acceptodds: a generated, GIN-indexed `tsvector` on `challenges` queried with `websearch_to_tsquery` plus a prefix match on the last word. No search service to run, and it is plenty at our size. Results are newest first; a relevance sort can come later.

## Code layout (2026-11-21)
**Ownership (Tobias, 2026-11-21):** our part is the runner and the Lean verifier; the platform team builds everything else. The two parts share no code.

- **`runner/`** (F-003): the Rust runner. See "Runner in Rust" below.
- **`verifiers/lean/`** (F-004): the Lean verifier. It's in this repository rather than its own, because leanvfy is changed for it. It's a separate component, with its own folder and image, and the runner treats it like any other verifier.
- **`verifiers/fake/`:** the trusted test verifier, used by the runner's tests.
- **`platform/`:** the web app, built by the platform team, **including F-005** (verification bookkeeping: queue, budget, retries, the two-run rule, evidence, resolving markets). A standalone `verification/` package once held a first version; it was deleted, and its last state is in git at `7c17a55`.
- **The interface between the two parts:**
  - The platform calls the runner's HTTP API with its key.
  - The platform reads the API's description from `runner/schemas/` (or `GET /v1/openapi.json`).
  - Per market, the platform stores the Lean verifier's commit, folder and image digest.
  - Nothing else crosses the boundary: the runner needs nothing from the platform.

## Runner in Rust (2026-11-21)

**Decision (Tobias):** the runner is a small Rust service behind its own HTTP API. Only the platform calls it.

**Reason:**
- It has one task (run a verifier safely), so it's small and self-contained.
- The API and the published JSON Schemas make its language independent of the TypeScript platform.
- Rust checks at compile time that every run state and verdict is handled, and ships as one static binary.

**Stack:**

| Part | Choice | Why |
|---|---|---|
| Toolchain | Rust stable (1.100, installed with rustup on the dev machine), edition 2024 | |
| Async runtime and HTTP | tokio, axum | standard, small |
| Data and contract | serde/serde_json, schemars for the JSON Schemas of job, result and `verdict.json` | the schemas are generated from the same types the code uses, so they can't drift |
| API description | OpenAPI 3.1, put together in `src/schemas.rs` from the same schemars schemas | one source for schemas and API description |
| Run state | SQLite via sqlx | minimal: no database server, and the runner never shares a database with the platform |
| Local adapter | the docker CLI through `tokio::process`, with the same arguments as the published re-run command | re-run parity (F-003) |
| AWS adapter | aws-sdk-ec2, plus OpenSSH for running the steps on the VM | as planned in "Runner, independent of the provider" |
| Tests | `cargo test`, proptest; test names carry the criterion (`f003_ac4_…`) | |

**History:** the runner started in TypeScript. Its run core was replaced by this Rust crate and deleted; its F-005 parts went to the platform team (see "Code layout").

**Tests that need Docker** skip themselves when no Docker daemon is reachable (e.g. in a command sandbox).

**Trust rules** (from the pen-test, `pen-test/REPLIES.md`):
- **The runner runs `job.verifier.image` exactly as given.** The platform must guarantee that it's the market's pinned verifier:
  - fixed when the market is created;
  - built by us from `verifiers/<name>` at that commit, and published by digest;
  - never influenced by a submitter.
- **The tamper check trusts the verifier's `/out/sources.json`.** That's deliberate: the verifier is trusted, pinned code. The runner itself never fetches untrusted repositories; that's leanvfy's jailed fetch inside the run.
- **Isolation for untrusted jobs comes only from the AWS adapter:** a VM per run, a security group per run, link-local traffic blocked for containers, IMDSv2 with a hop limit of 1, and no instance role.
  - The Docker adapter is refused in release builds.
  - **Jail permissions (decided with Tobias, 2026-11-21):** the Lean verifier runs prover code in bubblewrap jails, which need `--cap-add SYS_ADMIN` and `seccomp`, `apparmor` and `systempaths` set to `unconfined`. The runner grants them only where a throwaway VM per run is the boundary (the AWS adapter, both steps) and in the published re-run script. The local Docker adapter never grants them. `JAIL_PERMISSIONS` in `runner/src/docker_commands.rs`.
  - Every run has a process limit (`--pids-limit 4096`) and a memory limit.
  - On AWS, the disk limit is the run's own 150 GB volume.
- **Repository URLs must be on `https://github.com`**, the only host `prepare` can reach (its published git ranges). Adding a host means adding it to `RepoUrl` and its ranges to the AWS adapter.
- **One runner per AWS account and region:** the sweep finds machines and security groups by the `proofexchange-runner` tag, so a second runner in the same region (e.g. a smoke test against production's account) would sweep the first one's machines.

**The Lean verifier image is built by us from source** (Mathlib included), once per verifier version, and published to a registry by digest. Mathlib's prebuilt cache (`lake exe cache get`) is not used: a tampered cache could change what definitions mean in both challenge and submission alike, and the checkers wouldn't notice.

## The addition: Lean verification (2026-11-21)

### Verification service (F-005, 2026-11-21)

**Choice (Benedict's platform side):** F-005 is a worker process inside the platform app, `platform/src/server/verification/`, run as `npm run verification` and in production as the compose service `verification` (profile `verification`, on the tools image). It talks to the runner only through the runner's HTTP API, and it reads and writes the platform's Postgres directly.

- **State is on the `submissions` row:** `queued` → `verifying` (a run is at the runner) → `passed` / `rejected` / `couldnt_finish`, or `stalled` (operators alarmed; not a verdict, so it holds a market open). Each run's idempotency key is `<submission id>:<attempt>`; it is stored with the reserved budget *before* the request is sent, so a restart repeats exactly what was in flight (F-005-AC7).
- **Reuse (AC2)** is the existing rule in `submissions.ts`: the same locators on the same pair return the existing submission; after `couldnt_finish` a new one is queued.
- **The job is checked against `runner/schemas/job.schema.json`** (ajv) before anything is queued (AC8). The schema is copied into `platform/` because the image is built from `platform/` alone; a unit test fails when the copy drifts.
- **Budget (AC3):** the `verification_budget` table, one row per UTC month, reserved by a single conditional `UPDATE`. Real money, no link to the play-money ledger (AGENTS.md invariant 5).
- **Evidence (AC6):** the `verification_evidence` table, written once in the verdict's transaction, served at `GET /api/v1/submissions/{id}/evidence`. That URL is the permanent one; R2 can come later behind the same URL.
- **Alarms:** a JSON line on stderr (Loki) and a mail to `ADMIN_EMAILS`.
- **One worker at a time:** it holds a Postgres advisory lock for its lifetime.
- Ported from Tobias's standalone version (`verification/` at `7c17a55`); same logic, with the platform's tables as its store.

**Supersedes** the earlier plan of a `verifier` service that claimed submissions through an admin API and posted verdicts back. That plan predates the runner becoming its own service with its own API: the runner now does the isolation and holds the cloud credentials, so the platform side only does bookkeeping, and that is simplest next to the data. The claim and verdict endpoints are removed.

### Runner, independent of the provider

**Choice:** The verification service never calls a cloud provider directly. Each run goes through a small `Runner` interface, and each provider is an adapter.

**Reason:**

- Tobias doesn't want to be tied to one provider.
- Prices and availability change: Hetzner's CCX prices rose sharply in 2026, and its CCX types showed "currently unavailable" when checked.
- Proofs on the scale of the Riemann Hypothesis need more than some providers offer.
- Context: [spec-questions.md](spec-questions.md#proof-verification-2026-11-21).

**How it's split:**

- **A verifier is a container image, pinned by its digest** (`sha256:…`, never a tag). Tobias decided this on 2026-11-21. The image is built reproducibly from the verifier's git commit, and both are stored.
  - **Contract, the same for every verifier:**
    - Input: the challenge locator and the submission locator.
    - Output: a verdict JSON (passed / rejected / couldn't finish, with a reason), logs, and the hashes of what was checked.
    - Two runs of the same image:
      - `prepare` fetches sources and dependencies, with network access to git hosts only.
      - `check` runs with `--network none`.
  - **What the image contains:** the verifier's toolchain (for leanvfy: Lean, the kernels, comparator) and the prebuilt Mathlib of its paired release.
  - **Why an image:** one immutable, hash-addressed artifact, matching the locators in `platform.md`. Anyone can run the exact verifier locally with `docker run <image>@<digest>`.
  - **The container is not the security boundary.** Containers share the host's kernel. Isolation comes from a throwaway VM per run. Inside that VM, the container may get the privileges leanvfy's own sandboxes need (user namespaces, Landlock).
- **What a `Runner` adapter must do:**
  - Create a VM that meets the tier, from stock Ubuntu 24.04 plus Docker.
  - Allow outgoing traffic only to git hosts while `prepare` runs, then block all outgoing traffic.
  - Run the job over SSH, copy out the results, and destroy the VM.
  - Report its cost per hour.
  - An adapter that can't block outgoing traffic at the provider level, or can't give each job its own kernel, must not run untrusted jobs.
- **The queue, budget and tier logic belong to the verification service** (F-005, above). The queue is the `submissions` table, so no extra queue service is needed.
- **The machine never changes the verdict.** For now every run uses one fixed size: 4 vCPU, 16 GB RAM, 150 GB disk, 6 h. Tiers come later; then a tier maps to the smallest machine that meets it.
- **Evidence** (logs, hashes, versions, re-run command) is published by the platform at a permanent URL (F-005, above).

**Adapters:**

- **First:** a local VM adapter (QEMU/KVM) for development and tests.
- **First in the cloud: AWS EC2,** paid for by the free credits (Tobias, 2026-11-21).
  - Up to $200 for new accounts. The free plan only allows machines up to 8 GB RAM, so the account is upgraded to the paid plan, where the credits apply to `m7i.xlarge` (4 vCPU, 16 GB).
  - Billed per second.
  - Security groups can block outgoing traffic at the provider level.
- **After that:**
  - Google Cloud: $300 for 90 days, our machine size is allowed.
  - Hetzner Cloud: no free tier, but the cheapest once credits are used up.
- **Bigger machines later:** AWS EC2 for more than 192 GB RAM.
- **Candidates looked at (2026-11-21):**
  - **SkyPilot, as a second adapter:** one adapter would reach many clouds (AWS, GCP, Azure, OCI, Lambda, RunPod, Kubernetes, …). It picks the cheapest, retries failures, and cleans up after each job. Hetzner isn't among its clouds. Per-job egress blocking wasn't found in its docs, so it would have to be enforced inside the VM.
  - **E2B:** Firecracker microVMs with their own kernel, billed per second, up to 24 h. Check first whether leanvfy's sandboxes (user namespaces, Landlock) work inside them, and whether 16 GB RAM and 150 GB disk are available.
  - **Not suitable:**
    - Modal: gVisor instead of a real kernel, which likely breaks leanvfy's sandboxes.
    - Daytona: containers by default.
    - AWS Batch / Google Cloud Batch: mature, but each ties us to one cloud. They'd be fine as single adapters, though.

**Rejected:** Kubernetes or Nomad (too much to operate), and Terraform per job (built for long-lived infrastructure).

## Infrastructure (2026-11-21)

| Need                                      | Choice                                                                                       | Cost at the start                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| App, database, jobs, verification service | One VM with Docker Compose, as acceptodds. **Open:** our own Hetzner VM, or Benedict's host? | ~€5–15/month for our own VM                                 |
| Verification runs                         | AWS EC2 `m7i.xlarge` through the `Runner`, paid for by free credits; later Google Cloud, then Hetzner | $0 while the credits last (~$0.20/h, billed per second) |
| Email                                     | Resend, with SPF/DKIM/DMARC on our domain                                                    | $0 (max 100/day), then $20/month                            |
| DNS, TLS, CDN                             | Cloudflare free plan, with acceptodds' settings                                              | $0                                                          |
| Evidence storage                          | Cloudflare R2                                                                                | $0 up to 10 GB                                              |
| Errors, uptime                            | Sentry free tier, uptime check on `/healthz`                                                 | $0                                                          |
| CI                                        | GitHub Actions: lint, unit tests, integration tests with a Postgres service container        | $0                                                          |

This replaces two earlier choices from the same day:

- **Neon:** the database now runs in the compose file, as in acceptodds.
- **The extra AgentReady work:** see [agentready.md](agentready.md). It's now only a checklist of where acceptodds stands.

**Known gaps:**

- **One VM, no redundancy.** Backups stay on the VM's own disk, as in acceptodds, so losing the disk loses the data. The cheapest fix would be a nightly copy to R2; that would be a change to acceptodds, logged in the spec questions.
- **The cloud credentials sit on the same VM as the app,** but only in the `verifier` container, and limited to starting, stopping and firewalling verification machines.
- **Resend's limit of 100 emails per day** may be too low on launch day.

## Plan: how to proceed (2026-11-21)

Phase 1 is the runner ([F-003](../specs/features/F-003-runner.md)), the part Tobias called the most important. The app, built on acceptodds, comes after it.

### Step 1: decisions and accounts (humans)
1. **Finish F-003 and put it on the roadmap.**
   - F-003 still mentions "the tier" (input list, "of the chosen tier", AC4), although tiers were postponed. Remove these, and add the 150 GB disk.
   - Put `- F-003 Runner` under Phase 1 in [specs/roadmap.md](../specs/roadmap.md). Until then the AI may not build anything.
2. **Benedict:** a written OK or a license to reuse acceptodds code. The runner itself doesn't need it; the app later does.
3. **Yannick: leanvfy as a container image** following the contract above:
   - `prepare` / `check`, with a verdict JSON that tells rejected apart from couldn't finish
   - x86-64, with the prebuilt Mathlib of its paired release
   - his existing attack cases as test repositories

   The runner is built and tested with a fake verifier image until this exists.
4. **Tobias: an AWS account,** once step 2 below starts, so the 6 months aren't wasted.
   - Upgrade to the paid plan, and set budget alarms at e.g. $20 and $100.
   - Create a user with only these permissions: start and terminate EC2 instances, manage security groups, read and write the evidence bucket.
   - Put its keys in a local `.env`, never in git.
5. **Tobias: apply for credits now,** since approval takes weeks: AWS Activate, the Google for Startups Cloud Program, and AWS / Google Cloud research credits.
6. **Answer two numbers for F-003:**
   - the monthly budget (AC10)
   - where alarms go (AC6), e.g. an email address

### Step 2: build the runner (AI)
Each step comes with its acceptance tests, named after the criteria in F-003.
1. **Repository skeleton for the `verifier` service** in the acceptodds stack: Node 26, TypeScript strict, Vitest + fast-check, Postgres 19 for the queue. It's a plain service with a small command line to submit locators. The platform API comes later with the app.
2. **The `Runner` interface and the local VM adapter.** CI runs it on GitHub's Linux runners, which provide KVM.
3. **A fake verifier image** that follows the contract and can be told to pass, reject, time out, crash or disagree. With it come the tests for AC4, AC5, AC6, AC8, AC9, AC10 and AC11, all without Lean and without a cloud account.
4. **The queue, budget, retries, double run and evidence store** (S3 API; MinIO locally, R2 in production).
5. **The AWS adapter:**
   - `m7i.xlarge` with a 150 GB disk
   - outgoing traffic allowed only to GitHub's published address ranges while `prepare` runs, then removed
   - SSH only from the verifier
   - termination after every run, plus a sweeper that terminates anything left over (AC11)
6. **The real leanvfy image** from Yannick: AC1, AC2, AC3 and AC7, with known-correct, known-wrong and hostile test repositories.

### Step 3: then
- **The app on the acceptodds stack** (after Benedict's OK). The verification service then talks to it through the API.
- **The Google Cloud and Hetzner adapters,** when the AWS credits run out.
- **Tiers** (larger machines).
