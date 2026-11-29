# Architecture

> **History.** The old stack (`runner/`, `verifiers/lean`, `docker-compose.prod.yml`) was removed on 2026-11-25. What runs now: [backend-redesign.md](backend-redesign.md).

Maintained by the AI. Record the tech stack and each significant technical choice, with the reason.

## Principle: acceptodds plus Lean verification (2026-11-21)

**Decision (Tobias):** proofexchange is [acceptodds](https://github.com/PotentialHedge/acceptodds) (Benedict's play-money prediction market) plus Lean verification, and nothing else.

- Reference state: commit `ebd3033` (2026-11-12).
- acceptodds' `AGENTS.md` and `IMPLEMENTATION.md` explain the reasons behind its rules. They apply here unless this file says otherwise.

**Consequences:**

- **Same stack, same rules, same deployment.** Where acceptodds already answers a question, we take its answer and don't redesign it.
- **The only new architecture** is the verification service and its runner (sections below).
- **Spec requirements that acceptodds doesn't cover** are logged in [spec-questions.md](spec-questions.md#specs-vs-acceptodds-the-base). Each one is either dropped from the spec or becomes a deliberate addition; neither is decided here.
- **Before copying code:** acceptodds has no license file, so get Benedict's written OK, or a license, first.

## Stack (from acceptodds)

| Layer                          | Choice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime                        | Node 26, TypeScript strict                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Framework                      | Next.js 16 (App Router, server-rendered), React 19, `output: 'standalone'`                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Database                       | PostgreSQL 19 in its own container, no published port (acceptodds: 16, see Versions)                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Data access                    | Drizzle ORM + drizzle-kit, plain `pg` driver: real transactions, so `SELECT … FOR UPDATE` works                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Market maker                   | LMSR, as in acceptodds' `lib/lmsr.ts`. A YES/NO market is a market with two outcomes. **One difference** (Tobias, 2026-11-21): every market gets the same fixed collateral, i.e. a constant `b`. **The market's creator pays it** (`b · ln 2`), not a house account, and gets back what the market maker has left at resolution. acceptodds instead derives `b` per market from the expected number of traders. As in acceptodds, `b` never changes after creation.                                                                    |
| Auth                           | Better Auth with the API-key plugin (scopes `read`, `trade`, `admin`). Institution-email signup with codes. Agents sign in by a code mailed to the person.                                                                                                                                                                                                                                                                                                                                                                             |
| Email                          | Resend                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Validation and API description | Zod, one schema per boundary. OpenAPI 3.1 is generated from it, served at `/api/v1/openapi.json`, with docs at `/docs` (Scalar).                                                                                                                                                                                                                                                                                                                                                                                                       |
| Agents                         | `/llms.txt`, `/agent/start`, `/agent/updates`, idempotency keys, stable error codes                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| UI                             | Tailwind v4. A shared kit in `platform/src/components/ui/` built on Radix (`radix-ui`), so every control has the same look and correct keyboard, focus and screen-reader behaviour (2026-11-21). Exception (2026-11-23): `Dialog` and `ConfirmDialog` are the native `<dialog>` with `showModal()`, because Radix's dialog locks scrolling with `overflow: hidden` on `body`, which shifts the layout; the browser now gives the focus trap, Escape and focus return, and `overscroll-behavior` in `globals.css` keeps the page still. |
| Icons                          | Lucide (`lucide-react`, ISC) from 2026-11-26: one simple, consistent stroke set, imported per icon so only those used are bundled. It replaced text glyphs (☆/★, which look different in every font) and hand-drawn SVGs. acceptodds draws its own inline SVGs (`components/icons.tsx`); a standard set saves drawing each new one.                                                                                                                                                                                                    |
| Live prices                    | SWR polling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Jobs and backups               | An `ops` sidecar: cron calls the app's job routes and runs a nightly `pg_dump`, kept 14 days                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Tests                          | Vitest + fast-check (property-based), plus integration tests against a real Postgres                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Errors and uptime              | Sentry free tier; uptime check on `/healthz`, which checks the database                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Edge                           | Cloudflare (Origin CA, no caching of `/api/*`) → Traefik (rate limit keyed on `Cf-Connecting-Ip`) → app                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Deploy                         | Multi-stage Dockerfile, Docker Compose (`postgres`, `app`, `ops`). Migrations run as a separate step, never when the app starts.                                                                                                                                                                                                                                                                                                                                                                                                       |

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

| Package                        | acceptodds                              | We use                | Note                                                                                                                                                                                                                                                          |
| ------------------------------ | --------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node                           | 26                                      | 26.13 (LTS "Lithium") |                                                                                                                                                                                                                                                               |
| Next.js / eslint-config-next   | 16.4.6                                  | 16.4.6                | already the newest                                                                                                                                                                                                                                            |
| React                          | 19.3.0                                  | 19.3.1                |                                                                                                                                                                                                                                                               |
| PostgreSQL                     | 16                                      | **19** (19.0)         | Tobias's choice. A new major version, but it only affects the database server; the app talks plain SQL. Update to 19.1 as soon as it's out. Since version 18, the official image expects its volume at `/var/lib/postgresql`, not `/var/lib/postgresql/data`. |
| drizzle-orm / drizzle-kit      | 0.45.3 / 0.31.11                        | 0.45.4 / 0.31.11      |                                                                                                                                                                                                                                                               |
| better-auth (+ api-key plugin) | 1.7.6                                   | 1.7.27                |                                                                                                                                                                                                                                                               |
| zod / zod-to-openapi           | 4.6.5 / 9.1.0                           | 4.6.7 / 9.1.0         |                                                                                                                                                                                                                                                               |
| Tailwind                       | 4                                       | 4.3.5                 |                                                                                                                                                                                                                                                               |
| Vitest / fast-check            | 5.0.3 / 4.10.2                          | 5.1.1 / 4.10.3        |                                                                                                                                                                                                                                                               |
| Resend / SWR / pg              | 6.31 / 2.5.1 / 8.23                     | 6.39 / 2.5.1 / 8.23.1 |                                                                                                                                                                                                                                                               |
| TypeScript                     | 7 (native) for type checks, 6 for tools | same                  | the same split as acceptodds                                                                                                                                                                                                                                  |
| ESLint                         | 9.39                                    | **stays on 9**        | ESLint 10 exists, but Next.js's ESLint config still uses plugins (`eslint-plugin-import` 2.x, `eslint-plugin-react` 7.x) without confirmed ESLint 10 support                                                                                                  |
| Prettier                       | 3.9.9                                   | 3.10.1                |                                                                                                                                                                                                                                                               |

### Search: Postgres full-text search (2026-11-21)

The home page's search is Postgres full-text search, as in acceptodds: a generated, GIN-indexed `tsvector` on `challenges` queried with `websearch_to_tsquery` plus a prefix match on the last word. No search service to run, and it is plenty at our size. Results are newest first; a relevance sort can come later.

### Search and links (issue #18, 2026-11-24)

Phase 1 of issue #18, asked for directly. The design, its acceptance criteria and what is left for later are in [search.md](search.md). The choices, each still inside the stack above:

- **Still Postgres full-text search, no search service.** The theorem's declaration joins the vector (`challenges.statement`), and `sort=relevance` ranks by `ts_rank` with the existing weights. Enough at the issue's target size; search by meaning (pgvector) waits for a model choice and an evaluation set.
- **Recent participants, not activity** (2026-11-25, replacing the forward-decayed trade, comment and volume numbers of 2026-11-24, with the user's approval after the review of #24): `problem_participants` (per market until main's problems arrived, 2026-11-26), one row per problem and account with the time of its last trade or comment, written in that trade's or comment's own transaction; the sort counts the last 7 days' rows. The engine has no fee, so trades and volume could be inflated for nothing by trading back and forth, and comments by replying to oneself; an account counts once. An exact window needs no job and no decay, so the decay columns, their rebuild and their logarithms are gone.
- **Offset pagination for the ranked sorts,** keyset for newest first: a ranked order changes as trades arrive, so a keyset over it would skip or repeat rows anyway.
- **Links as two tables with foreign keys** (`challenge_links`, `comment_links`), recorded once when the text is written, since descriptions and comments are immutable; no polymorphic table, no link types (vision.md: no central judge of how statements relate). Only absolute URLs on the site count, because comments render relative links without an href (`lib/markdown.ts`), a security decision kept as it is.
- **Comment pages (`/comments/<id>`) as permalinks** rather than anchors on the market page, whose discussion loads a page at a time.
- **Market sorts** (relevance, newest, most participants this week, ending soon, recently active) in a native `<select>` (`ui/NativeSelect`; main's Radix `ui/Select` keeps its name): it posts with the home page's plain GET form, so it works without JavaScript, and phones show their own picker, as `Dialog` is native for its own reason. Comments sort newest, oldest or by most replies.
- **Links are read off the Markdown tree, parsed as the page renders it** (`lib/markdown-tree.ts`, 2026-11-25): a link's target, never its text, and nothing in code. GFM comes from its parts (`micromark-extension-gfm-*`, `mdast-util-gfm`) instead of `remark-gfm`, leaving out the tokenizer for bare URLs, whose time is quadratic in punctuation after a URL (seconds for a long description, in rendering too); `mdast-util-gfm`'s pass over the tree links them in linear time. One list of plugins (`MARKDOWN_SYNTAX`) serves both the renderer and link recording. Texts nested more than 32 levels deep are refused, since parsing and rendering recurse per level.
- **Lists carry summaries where they show summaries** (2026-11-25): a market list never carries the Lean statement, `view=summary` leaves out the description too, and markets are read without the challenge's source and search vector. The market page lists and polls summaries.
- **The grouped home list is one window pass** (`views.groupedPage`): numbering each question's due dates and its sort values together, then reading only the page's rows. Measured at 100,000 markets (`npm run bench:search`): 49–61 ms, from 500–1,100 ms with the earlier IN-subquery.
- **Links point at problems** (2026-11-26, after main moved comments, follows and reactions onto problems): `challenge_links` and `comment_links` hold a `problem_id`; a link to a market, trade or comment counts for its problem. A comment locks only its own problem row (`FOR NO KEY UPDATE`), never a market, so it cannot deadlock with a trade; linked problems are resolved without locks.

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

> **Superseded (2026-11-25):** the backend redesign (#8, #10, PR #11; see "Backend redesign" below and [backend-redesign.md](backend-redesign.md)) replaced this runner and the old Lean verifier, and removed their code (`dd58585`). Kept as the record of what was decided and why.

**Decision (Tobias):** the runner is a small Rust service behind its own HTTP API. Only the platform calls it.

**Reason:**

- It has one task (run a verifier safely), so it's small and self-contained.
- The API and the published JSON Schemas make its language independent of the TypeScript platform.
- Rust checks at compile time that every run state and verdict is handled, and ships as one static binary.

**Stack:**

| Part                   | Choice                                                                                           | Why                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Toolchain              | Rust stable (1.100, installed with rustup on the dev machine), edition 2024                      |                                                                                       |
| Async runtime and HTTP | tokio, axum                                                                                      | standard, small                                                                       |
| Data and contract      | serde/serde_json, schemars for the JSON Schemas of job, result and `verdict.json`                | the schemas are generated from the same types the code uses, so they can't drift      |
| API description        | OpenAPI 3.1, put together in `src/schemas.rs` from the same schemars schemas                     | one source for schemas and API description                                            |
| Run state              | SQLite via sqlx                                                                                  | minimal: no database server, and the runner never shares a database with the platform |
| Local adapter          | the docker CLI through `tokio::process`, with the same arguments as the published re-run command | re-run parity (F-003)                                                                 |
| AWS adapter            | aws-sdk-ec2, plus OpenSSH for running the steps on the VM                                        | as planned in "Runner, independent of the provider"                                   |
| Tests                  | `cargo test`, proptest; test names carry the criterion (`f003_ac4_…`)                            |                                                                                       |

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
- **No fetching during a run (2026-11-22, the challenge as a snapshot again):** the challenge and the submission are both git bundles the platform stored in S3 (`snapshots/<bundleSha256>.bundle`, named by the sha256 of the bundle file). The job carries `challenge = { snapshot, module, theorem }` and `submission = { snapshot, module }`, each `snapshot = { commit, sha256, bundleSha256 }`, where `sha256` is the commit's tree digest (what the verifier recomputes and `sources.json` reports). The runner reads both bundles before a machine starts, refuses bytes that don't hash to `bundleSha256` (pen-test round 5, F1; `runner/src/snapshots.rs`) and puts them into the machine's `/in` (`challenge.bundle`, `submission.bundle`, plus `job.json`). Both steps run with `--network none`, and the machine's security group allows nothing out once the image is pulled. Submissions may depend only on the image's Mathlib. The only URL left in a job is the verifier's source, for information.
- **The platform takes the snapshots (2026-11-23, issue #4, done by the runner side with Tobias's agreement):** `platform/src/server/snapshots/`, when a challenge or a submission is created, in the web app's request.
  - **How:** a git fetch of the commit _with its history_ into a fresh bare repository (a shallow fetch's bundle lacks the parent commits, and the verifier's `index-pack --strict` refuses it), the tree digest exactly as `tree-digest.sh`, `git bundle create`, then `PutObject` with `If-None-Match: *` and a SHA256 checksum (Object Lock needs one). Tests and development use a `dir:` folder, the runner's `RUNNER_SNAPSHOTS=dir:`.
  - **Untrusted repositories:** https and github.com only (`GIT_ALLOW_PROTOCOL=https`), no system or user git config, no hooks, credentials or prompts, `fsckObjects` on, nothing checked out (so no filters, LFS or submodules); 120 s, 300 MB while fetching, the verifier's tree limits, the runner's 100 MB bundle limit; at most 2 snapshots at once and 16 waiting. Only the module's file is read back, for the statement on the market page.
  - **Why in the web app, not a separate service:** it runs no repository code, only git on bytes, under the limits above; a separate snapshot service is the step if abuse or load shows up (with issue #2's per-user limits).
  - **Users never send a hash.** Locators are `{ repoUrl, commit }`; the platform computes `sha256` and `bundleSha256` and stores them (`bundle_sha256` columns). Challenges and submissions from before have none and can't be run.
  - **The platform can only write the bucket** (`platform-snapshot-uploader`: `s3:PutObject` on `snapshots/*`). Offering the bundles with the evidence (F-005, "Evidence") needs read access or the platform's own copy: open.
- **Where the runner runs (2026-11-23, Tobias):** on ben-docker-1, as the `runner` service of the platform's compose project (profile `verification`, `runner/Dockerfile`), reachable only on that project's network as `http://runner:8090`. It needs no Docker socket: verifiers run on the EC2 machines.
- **Runners own their machines (pen-test N1, 2026-11-22):** every instance, volume and security group carries two tags, `proofexchange-runner` (the machine id) and `proofexchange-runner-owner` (the runner's `RUNNER_ID`). Listing, the sweep and `destroy` only see the runner's own, so a second runner in the same account and region (e.g. the smoke test, `RUNNER_ID=smoke`) never sweeps the first one's machines. The IAM policy (`runner/aws-iam-policy.json`) enforces the same per runner id, and limits `RunInstances` to the two instance types. The Docker adapter uses its machine folder (`root`) as the ownership record instead.

**The Lean verifier image is built by us from source** (Mathlib included), once per verifier version, and published to a registry by digest. Mathlib's prebuilt cache (`lake exe cache get`) is not used: a tampered cache could change what definitions mean in both challenge and submission alike, and the checkers wouldn't notice.

## The addition: Lean verification (2026-11-21)

> **Superseded (2026-11-25):** the backend redesign (#8, #10, PR #11; see "Backend redesign" below and [backend-redesign.md](backend-redesign.md)) replaced this runner and the old Lean verifier, and removed their code (`dd58585`). Kept as the record of what was decided and why.

### Verification service (F-005, 2026-11-21)

**Choice (Benedict's platform side):** F-005 is a worker process inside the platform app, `platform/src/server/verification/`, run as `npm run verification` and in production as the compose service `verification` (profile `verification`, on the tools image). It talks to the runner only through the runner's HTTP API, and it reads and writes the platform's Postgres directly.

- **State is on the `submissions` row:** `queued` → `verifying` (a run is at the runner) → `passed` / `rejected` / `couldnt_finish`, or `stalled` (operators alarmed; not a verdict, so it holds a market open). Each run's idempotency key is `<submission id>:<attempt>`; it is stored with the reserved budget _before_ the request is sent, so a restart repeats exactly what was in flight (F-005-AC7).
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
- Context: [spec-questions.md](spec-questions.md).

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
  - **Live since 2026-11-22:** region `eu-north-1`, snapshot bucket `proofexchange-snapshots-kstvm9` (versioning, Object Lock Governance 10 years, SSE-S3, TLS only), runner IAM user with only `runner/aws-iam-policy.json` (`RUNNER-ID=prod`), platform upload user with `s3:PutObject` on `snapshots/*` only. Smoke test passed against both (free-plan machine, 1 cent).
- **OVH Public Cloud (via Nairon GmbH), considered 2026-11-22, deferred:** Tobias decided to stay on AWS for now. If it comes: an OpenStack adapter (Keystone application credential, Nova, one Neutron security group per machine, owner tags) sharing the AWS adapter's cloud-agnostic machine logic, in its own OVH project; S3-compatible Object Storage would need an endpoint override and own credentials in `snapshots.rs`. There's no IMDSv2-style protection there, so the link-local block is essential.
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

## Proposal: statement checks and more job kinds (not decided, 2026-11-21)

**Question (2026-11-21 session):** should we add a queue and worker model, so that the statement of a new market is checked for compile errors (without a proof), paid for by the user? Is there a good way to do it on AWS? Is a scheduler that can dispatch to other workers worth having?

**Short answer:** the queue and the worker already exist. Add a second _job kind_ to them; don't add AWS queue services.

### What exists

- **Queue:** the `submissions` table. **Worker:** the F-005 verification worker (one at a time, under a Postgres advisory lock). **Executor:** the runner, through `POST /v1/runs`, on a throwaway VM. **Budget:** `verification_budget`. No broker.

### Why a statement check isn't a light job

- Compiling a Lean file **runs code in it** (macros, `#eval`, `run_cmd`, a `lakefile.lean`). A statement is as untrusted as a proof, so it needs the same isolation: a throwaway VM, no network after `prepare`. That rules out the app process, a Lambda and a shared-kernel container.

### What would have to change

1. **Runner job:** `submission` is required in [`runner/schemas/job.schema.json`](../../runner/schemas/job.schema.json). Make it optional or add a job kind.
2. **Runner limits:** `GET /v1/limits` announces one fixed machine (4 vCPU, 16 GB, 150 GB, 6 h). A statement check needs a short limit and a small `maxCostCents`. That is the postponed "tiers" ([F-003](../specs/features/F-003-runner.md), out of scope) in its smallest form: a resource class per job kind.
3. **Verifier:** a statement mode in [F-004](../specs/features/F-004-lean-verifier.md). It checks that the file compiles on the pinned Mathlib, that the named theorem exists and is a proposition, and that what the statement depends on has no `sorry` and no axiom outside the allowed list (open question F-003 AC1). It can't say whether the statement is _faithful_. Modules like formal-conjectures' contain `sorry` in sibling theorems, so it checks the one declaration's dependencies, not the whole module.
4. **Platform:** a `statement_checks` table next to `submissions`, with the same pattern (`queued` → `verifying` → `passed`, `rejected` or `couldnt_finish`; attempts; the stored run key; who paid), the same worker, retries and budget reservation (F-005). A market may be created only on a challenge with a `passed` check. A stored verdict is reused for the same locator, as in F-005-AC2.

### Cost and latency (estimates, not measured)

- **Money isn't the issue.** At ~$0.20/h, billed per second, a 3-minute run on `m7i.xlarge` is about a cent. **Abuse is:** thousands of statements, each allowed to run to the limit. So: a short time limit (say 10 minutes), a small `maxCostCents`, and the monthly budget as the cap.
- **Latency** is the VM boot, the pull of the verifier image (it carries a prebuilt Mathlib, several GB; I haven't measured ours) and the compile of the challenge's own dependencies. For the pull, **bake an AMI with the image already on disk.** That's safe: the image is pinned by digest, and every run still starts a fresh VM from the AMI. Don't keep warm stopped instances: their disks would survive between runs and break "a fresh machine every run".

### Who pays

Play money is the platform's currency; verification costs real money from a separate budget (AGENTS.md invariant 5: no link to the ledger).

|       | What                                                        | For                                                                                                | Against                                                                                          |
| ----- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **A** | a play-money fee to the house account (a new ledger reason) | deters spam; keeps invariant 5; the conservation test still holds                                  | doesn't recover the real cost                                                                    |
| **B** | a free daily quota per account, then A                      | friendly to new users; Tobias's [notes](../specs/notes/general.md) want market creation encouraged |                                                                                                  |
| **C** | real money (for example Stripe)                             | recovers the cost                                                                                  | breaks invariant 5; payment and legal burden; the platform team's draft lists "Payments" as open |

**Recommendation:** B, capped by the monthly verification budget, with the fee refunded when the run ends in `infrastructure_error` (our failure, never the creator's, as in F-005). **To confirm:** does "pay" mean play money or real money?

### AWS options

| Option                                      | Verdict            | Notes                                                                                                                                                                                                                                            |
| ------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **EC2 per run through the runner** (as now) | **recommended**    | add the pre-built AMI; about a cent per check                                                                                                                                                                                                    |
| **Fargate** as a second runner adapter      | possible later     | each task gets its own Firecracker microVM, so its own kernel (AWS docs); up to 200 GiB ephemeral storage; no hard time limit. **Unverified here:** whether leanvfy's sandboxes (user namespaces, Landlock) work inside, and the image pull time |
| **Lambda**                                  | no                 | per AWS's decision guide: 15 minutes, and a 10 GB image limit. Lean plus Mathlib probably doesn't fit. "Lambda MicroVMs" (June 2026) appear only in third-party reports                                                                          |
| **AWS Batch**                               | no, already judged | ties us to one cloud; containers on EC2 share the host kernel                                                                                                                                                                                    |
| **SQS, Step Functions**                     | no                 | Postgres is already the queue, with the idempotency and the budget logic next to the data                                                                                                                                                        |

### A scheduler that dispatches to other workers?

- **Two levels exist already:** the platform decides _when_ and _how much_ (queue, budget); the runner decides _where_ (adapters, concurrency).
- **Cheapest next step:** the platform keeps a list of runner endpoints and picks one by what `GET /v1/limits` announces (machine, price, job kinds). It pays off when the AWS credits end and a second cloud joins; when a verifier needs a different machine (a GPU); or when statement checks want a small machine. A general scheduler isn't worth it: Nomad and Kubernetes were rejected above.
- **Workers we don't operate can't be trusted with a verdict.** The two-run rule on different machines (F-005-AC5) only helps if the machines have different operators. Community workers are a later, separate question.

### When

Before users, rather than admins, can create challenges. Until then, only admins create them, or an admin runs the check by hand.

## What we use, and how stable the contracts are (checked in the code, 2026-11-21)

### The stack, with the Python names

| Concern                   | What the code uses                                                                                                                                          | Python counterpart              |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Language, runtime         | TypeScript on Node 26                                                                                                                                       |                                 |
| Web and API               | Next.js 16 route handlers under `platform/src/app/api/v1/`                                                                                                  | FastAPI or Flask                |
| Database                  | PostgreSQL                                                                                                                                                  | same                            |
| ORM and table definitions | **Drizzle ORM**; tables are TypeScript in [`platform/src/db/schema.ts`](../../platform/src/db/schema.ts)                                                    | SQLAlchemy / SQLModel           |
| Migrations                | **drizzle-kit**: `drizzle-kit generate` writes SQL files into `platform/drizzle/`; `npm run db:migrate` applies them as a separate step, never at app start | Alembic                         |
| API contract              | **Zod** schemas in `server/api/schemas.ts`, used to parse requests, to validate every response on the way out, and to generate the **OpenAPI 3.1** document | Pydantic plus FastAPI's OpenAPI |
| Auth                      | Better Auth (sessions, API keys with scopes)                                                                                                                |                                 |
| Runner                    | Rust: axum, **sqlx with SQLite** (one `CREATE TABLE IF NOT EXISTS runs`), schemars for the JSON Schemas and the OpenAPI document                            |                                 |

The API shapes (Zod) are separate from the table definitions (Drizzle), with mapping functions in between (`present*` in `server/views.ts`). A column can change without changing the API, and the other way round.

### How stable is it?

- **Data model: young.** Every platform and runner commit is from 2026-11-21. `schema.ts` has 7 commits and 17 table definitions (plus Better Auth's). There are four migration files: `0000_init.sql` was regenerated from the schema and edited in place, and the later changes (email sign-up, the challenge source, search and follows) are separate, appended migrations 0001 to 0003, which is the practice the freeze rule below asks for. But **no database with real data exists yet, so no migration has ever run against data.** Names have settled (the "problem to challenge" rename has landed, and sign-in now matches F-001's institution email), but everything is still one day old.
- **Platform API: a good start, no written policy.** The path is `/api/v1`, and `API_ERROR_CODES` carries a comment that renaming or removing a code is a breaking change and adding one is not. A test checks that every route file has an OpenAPI operation. But nothing says what else counts as breaking, and the OpenAPI document isn't committed as a file, so a breaking change doesn't show up in a code review.
- **Runner API: the most disciplined.** The JSON Schemas under `runner/schemas/` are generated from the Rust types and tests check that the committed files equal the code (F-003-AC13). The platform keeps a copy of the job schema and a drift test (`runner-contract.test.ts`). Two planned changes would break today's clients, though: an optional `submission` or job kinds, and limits per job kind ([the statement-check proposal](#proposal-statement-checks-and-more-job-kinds-not-decided-2026-11-21)). They'd need to be additive, or a `/v2`.

### Before the first real data

1. **A freeze rule for `/api/v1`:** additive only (new optional fields, endpoints and error codes are fine; renaming, removing or tightening is `/v2`). Write it into `platform/AGENTS.md` and [F-002](../specs/features/F-002-agents.md), which only promises stable error codes today.
2. **Commit the generated OpenAPI file** (or a snapshot test) and run an OpenAPI diff tool in CI (oasdiff is one) so breaking changes get flagged.
3. **Migrations from the first deployment on:** append-only, never edit or regenerate `0000`; a CI check that `drizzle-kit generate` produces nothing new; renames in two steps (add the new, migrate, then drop the old); try each migration on a copy of real data.
4. **Decide that public identifiers are permanent:** UUIDs and slugs appear in URLs and in agents' memory.

These also matter for the decoupling below: a separate web app is generated from the OpenAPI document, so that document has to be the contract.

## Direction: decouple the website from the backend (mid term, 2026-11-21)

**Direction (2026-11-21 session):** in the mid term, separate the website from the backend and runner side. It isn't scheduled and hasn't been discussed with the platform team, who own `platform/` ([Code layout](#code-layout-2026-11-21)) and built it on the "same stack, same deployment" principle at the top of this file. So it is a deliberate departure and needs their agreement. Diagram: [diagrams/01-services.md](diagrams/01-services.md#3-mid-term-shape-the-website-decoupled-from-the-backend-proposed).

### Where we are (checked in the code)

- **Already separate:** the runner (own service, API, published schemas), the verifier images, the verification worker (its own process and compose profile; it talks to Postgres directly), `ops`, and the planned agent discovery service ([a2a.md](a2a.md)).
- **Together:** one Next.js app in `platform/` serves the UI, `/api/v1` and Better Auth, and holds the engine and the database access: one image, one deploy.
- **The seam exists in principle.** The invariant "everything the UI does goes through the public `/api/v1`, no private endpoints for the UI" ([`platform/AGENTS.md`](../../platform/AGENTS.md)) holds for the client components (trading, comments, the live market view), which call the API over HTTP.
- **Where it leaks:** the server-rendered pages read data in-process. `app/page.tsx` and `markets/[slug]/page.tsx` import `@/server/views` (and the market page `@/server/comments`), and `account/page.tsx`, `sign-in/page.tsx` and the market page check the session through `@/server/auth`. These are the same read models and session checks the API handlers use, not extra endpoints, but they bypass HTTP. A separate web app would have to call the API instead, and validate sessions against it.

### Target shape

- **`web`:** UI only, server-rendered, no database access. **`api`:** engine, ledger, auth, `/api/v1`, the OpenAPI description. **`worker`**, **`runner`**, **`ops`** as now, plus the planned agent **`board`**.
- **Route by path at the edge** (Traefik): `/api/*` to `api`, the rest to `web`. One origin, so cookie sessions and Better Auth keep working without CORS.
- `api` stays TypeScript and the same code. It doesn't have to stay inside Next.

### Why it fits this project

- The [vision](../specs/vision.md) wants an open foundation others build on, and the invariant says the API is the product. A website that is only one client makes community frontends, a CLI, MCP and the benchmark's agents equal citizens.
- **Different threat profiles:** the web tier is public, rendered and cacheable; the API tier handles money. Only `api` and `worker` hold database credentials.
- **Independent deploys, rollbacks and scaling.** Today a UI tweak redeploys the engine, and migrations ride along.

### Costs and risks

- More services for a small team, and a second hop (`web` to `api`) for each server-rendered page.
- **Server rendering must stay.** AgentReady READ-01 (a MUST) wants the answer in the initial HTML ([agentready.md](agentready.md)), so a client-only app is out; the web tier renders on the server and calls the API from there.
- It needs a typed client generated from the OpenAPI description, which depends on that description being complete (F-002-AC1: every call the website makes is in it).
- It departs from "same deployment as acceptodds", so it needs Benedict's agreement; it is his code and deployment.

### Cheap steps that keep the option open now

1. A lint rule (`no-restricted-imports`) that forbids `@/server` and `@/db` in `app/**` pages and in `components/`, so no new leaks appear.
2. Move the pages' reads from `@/server/views` into one small API-client module typed from the OpenAPI description: in-process today, over HTTP later, same call sites.
3. Keep auth on same-origin cookies, and path routing in mind when choosing hosts.
4. Keep the worker out of the web image (it is already a compose profile).

### Triggers for the real split

A second frontend (mobile or community), web traffic that needs its own scaling or CDN, a team or release-cadence split, or a stack change on the web side.

## Direction: controlled copies of the whole stack (2026-11-21)

**Direction (2026-11-21 session):** be able to spin up a controlled copy of the entire stack from a commit, run benchmarks against it, and throw it away. Staging is a long-lived copy of the same kind. It isn't scheduled. Design, the gaps found in the code and the order of work: [staging.md](staging.md); what runs on a copy: [benchmark.md](benchmark.md); diagram: [diagrams/01-services.md](diagrams/01-services.md#4-environments-staging-and-disposable-copies-proposed).

- **Why it fits:** images are already tagged per commit, the seed is deterministic, the runner is a separate service behind an API, and the API is the only way in.
- **What stands in the way (checked):** no compose file runs the whole thing (dev is the database only, production is bound to Traefik); the runner has no image and no selectable fake provider; the app image runs in production mode, which refuses to drop mail; the engine's trade path reads the real clock.
- **Related:** each service a copy has to start is one more reason to keep the seams clean ([the decoupling direction](#direction-decouple-the-website-from-the-backend-mid-term-2026-11-21)).
- **It restructures compose files the platform team owns,** so it needs their agreement.
- **Underneath it sits a bigger gap:** almost none of the infrastructure is code (hosts, DNS and TLS, the AWS setup, registry, secrets, CI, backups). What is missing, a tool suggestion and an order of work: [infrastructure.md](infrastructure.md).

## Infrastructure as code: tool choices (2026-11-21)

**Chosen by the AI under the project rules ("you choose the tech stack"); the platform team can veto.** Evidence (stars, licences, release dates, provider versions, survey figures with their sources) and the comparison: [infrastructure.md](infrastructure.md#tool-decisions-2026-11-21).

| Job                                    | Choice                                                                         | Reason                                                                                                                                                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Declare cloud, edge, DNS, buckets, IAM | **OpenTofu** (pin 1.13.x)                                                      | MPL-2.0 under the CNCF; runs the same providers as Terraform, all current on its registry (aws, cloudflare, hcloud, tailscale, github); Terraform is BSL-licensed and owned by IBM; Pulumi is the runner-up, a good tool run by one company whose paid tiers moved this year |
| State                                  | an **AWS S3 bucket** with `use_lockfile`, plus OpenTofu state encryption       | native locking needs no extra table; R2's conditional-write support is unconfirmed                                                                                                                                                                                           |
| Machine image                          | stock Ubuntu plus cloud-init now; **Packer** when measured boot time hurts     | no measured need yet                                                                                                                                                                                                                                                         |
| Host configuration                     | **cloud-init** plus docker compose                                             | Ansible only if the existing hand-managed host stays; Kamal later for a plain VM                                                                                                                                                                                             |
| Secrets in git                         | **SOPS with age**                                                              | small team, no service to run                                                                                                                                                                                                                                                |
| CI and deploy                          | **GitHub Actions** with **OIDC** to AWS; Tailscale for the host (already used) | no long-lived cloud keys in CI                                                                                                                                                                                                                                               |
| Image registry                         | **GHCR**                                                                       | verifier images should be public and pinned by digest anyway                                                                                                                                                                                                                 |

**Boundary:** OpenTofu manages what lives for months; the runner keeps creating and destroying the per-run VMs and firewalls ("Terraform per job" stays rejected above), inside guardrails OpenTofu sets. Not chosen: Terraform Cloud and similar control planes, Crossplane and Kubernetes, AWS CDK (AWS only).

## Infrastructure (2026-11-21)

| Need                                      | Choice                                                                                                | Cost at the start                                       |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| App, database, jobs, verification service | One VM with Docker Compose, as acceptodds. **Open:** our own Hetzner VM, or Benedict's host?          | ~€5–15/month for our own VM                             |
| Verification runs                         | AWS EC2 `m7i.xlarge` through the `Runner`, paid for by free credits; later Google Cloud, then Hetzner | $0 while the credits last (~$0.20/h, billed per second) |
| Email                                     | Resend, with SPF/DKIM/DMARC on our domain                                                             | $0 (max 100/day), then $20/month                        |
| DNS, TLS, CDN                             | Cloudflare free plan, with acceptodds' settings                                                       | $0                                                      |
| Evidence storage                          | Cloudflare R2                                                                                         | $0 up to 10 GB                                          |
| Errors, uptime                            | Sentry free tier, uptime check on `/healthz`                                                          | $0                                                      |
| CI                                        | GitHub Actions: lint, unit tests, integration tests with a Postgres service container                 | $0                                                      |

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

## Backend redesign (issues #8 and #10, branch `backend-redesign`)

Design, reasons and decisions are in [backend-redesign.md](backend-redesign.md). In short: Cloudflare Workers with vinext and Hyperdrive to our own Postgres; a verification Worker with its own database role; Rust executors with gVisor on machines that exist only while there is work; a prepaid compute wallet per account. It replaces the runner service, its SQLite database and the two-run rule at the cutover. Choices of the Lean part:

- **One manifest, no expressions.** Steps, groups, fetches and fan-outs are data; all logic is in the verifier's containers.
- **Archives by a key over everything a step can read,** computed by the platform, instead of a key a verifier names: no verifier or submission can reach another's archive.
- **Optimistic pointers plus one builder at a time,** so a lost node costs time and never an archive.
- **Lake's own API (a small compiled program) lists packages and modules,** since `lake query` shows no package edges and no options.
- **`compile` calls `lean` itself for the package's own modules (issue #22, 2026-11-29; PR #162, merged as lean-verifier#1),** asked for by Yannick on PR #141. `lake build` first checks that every module of the dependencies is up to date (8,763 jobs for Mathlib), about 7.5 s of each `compile` without gVisor and 20 s in gVisor ([lake-overhead.md](https://github.com/theproofnetwork/lean-verifier/blob/main/notes/lake-overhead.md)), while the archives' keys already say so. The plan step's program, which loads the workspace anyway, also writes how Lake would compile each own module (`plan.own`: source, arguments, options, package, own imports) and Lake's `LEAN_PATH` order. `compile.py` checks it (it is as untrusted as the step), writes the setup file Lake would without the list of imported files (Lean finds them through `LEAN_PATH`, byte for byte the same `.olean`), and compiles in import order, writing a `.trace` last so a saved run resumes. Lake is kept for loading the configuration (plan step), for `lake env` in the `build` step, and as the fallback for anything `lean` alone wouldn't do the same: the module system, plugins and shared libraries, precompiled modules, extra targets and `needs`, a module more than one package provides, other build directories, links, names that aren't plain, or a plan that doesn't check out.
- **Python for the steps' scripts:** they parse JSON and untrusted manifests, which shell does badly. Standard library only.
- **Snapshots on Workers are taken by fetch nodes, without history,** and differ from the older notes above: users name github.com repositories only, and dependencies may come from any public host (issue #10), by name, never an address.
- **Submodules are copied without their content (issue #176, 2026-11-29):** a commit with a gitlink is copied as it is, so a checkout leaves an empty folder, which is what Lake does with a dependency (it runs a plain `git clone`). Before, any such repository was refused, so a run whose dependency had one couldn't finish. The tree digest takes a gitlink as `160000 <commit id> <path>\0` (`contract/tree-digest.sh`, `snapshots/git.ts`, `inspect.pl`); trees without one keep their digest. It counts no lines and isn't in the browsable copy. The fetch report names the first one (`submodule`, optional), and `snapshot()` still refuses one in a challenge or a submission: a module there that needs its files would fail to build, which would read as a wrong proof. Fetching their content was left out: it would make one source several repositories, from URLs an untrusted `.gitmodules` names. **Deploy the platform before the nodes:** the report is a strict object, so a platform from before it refuses a node's report with the new field.

## Problem tags (issue #54, 2026-11-26)

Tags are a `text[]` column on `problems` with a GIN index, not a tags table: a tag is only a label in one spelling
(`platform/src/lib/tags.ts`), so there is nothing else to store per tag, every list reads them with the problem it
already joins, and `tags @> array[…]` filters by the index. A table would be needed if tags got descriptions,
moderation, or renames; moving the array into one then is a plain migration. Only a problem's creator or an admin may
set them, so the list of tags can't be flooded by anyone with an account.

## Security headers in the web Worker (issue #40, 2026-11-26)

`src/worker.ts` sets the Content-Security-Policy and the other security headers (`server/security-headers.ts`) on every
response, because `next.config.ts`'s `headers()` never reached pages on Workers. Each request gets a fresh nonce; the
Worker also puts the policy on the _request_, from which vinext reads the nonce for its own scripts, as Next does from
middleware. No `'strict-dynamic'`: the analytics script is added from code, so its origin is listed instead. Styles
allow `'unsafe-inline'` (React `style` attributes, KaTeX). `/docs` keeps its own policy and loads Scalar with an
`integrity` hash. Tested against the Workers build (`npm run test:workers`), not `next dev`, which never runs the Worker.

## Problem numbers and URLs (issue #38, 2026-11-27)

A problem's short id is `problems.number`, a Postgres identity column starting at 100 (migration
`0015_problem_numbers.sql` numbers existing problems by creation, then moves the sequence past them). It is written
`P<number>`. An identity column, not a counter in code: the database hands out each number once, even when two problems
are made at the same moment.

- **URLs.** The canonical page is `/problems/<number>`. `/p/<number>` and `/p/<slug>` (the share link) redirect there,
  and so do the older `/problems/<slug>` and `/problems/<id>`, with their query. This is our reading of Ben's answer;
  it is logged in spec-questions.md. Every path comes from `lib/links.ts` (`problemPath`, `problemSharePath`), which
  takes `{ number, slug }`, so making another form canonical is a change in one place. The redirects are temporary
  (307), so browsers don't cache them while the choice may still change.
- **Slugs.** A slug never looks like a number (`123`, `p123`): new ones get `-problem` appended, and the migration
  renames any old one. So a path segment is a number exactly when it is digits, or `P` and digits.
- **`P123` in text.** It is linked when rendered (`remarkProblemRefs` in `lib/markdown.ts`) and recorded as a link
  (`problemRefs` in `lib/markdown-tree.ts`, via `linkedPages`). Neither happens in code, maths or a link's text. The
  rule is a capital `P` and 3 or more digits with no leading zero, standing alone, so "step P1" stays text. The rendered
  href is built from the digits only. A number with no problem behind it still renders as a link, to a 404, because the
  renderer does not know which numbers exist; it is never recorded as a link.

## Opening markets: the Create tab and pending markets (issue #72, 2026-11-27)

A Create tab (`/create`, shown signed out too) opens a market on a new statement, or, from a problem's page
(`[another due date]`, `/create?problem=<number>`), another market on one of its statements. The page uses only the
public API (`POST /markets`, `GET /verifiers`); `GET /verifiers` now also carries `marketCollateralMicro`, so an agent
sees the cost before it asks.

**Pending markets (Ben's choice on #72, over "keep the tab open and retry"):** when the verifier must first check the
challenge (`check_challenge`) and hasn't passed it, `POST /markets` answers `202` with a pending market instead of
`503 challenge_being_checked`.

- **Storage:** the `pending_markets` table (migration `0016_pending_markets.sql`): who, which challenge and verifier,
  the problem, due date and slug as asked, and a status `checking` → `opened` (with `market_id`) / `failed` (with an API
  error code and message) / `cancelled`. A partial unique index makes asking twice while it checks one row.
- **Who opens it:** `server/pending-markets.ts` `settlePendingMarkets`, idempotent. The outbox calls it for the pair
  when a check's run ends (`run.done`/`run.stalled`, recognised by its run subject, `checkOf`), so a market opens
  right after its check; the web Worker's per-minute cron sweeps all of them too, in case the outbox missed one.
  The check's state is read by `checkState` in `compute/challenge.ts`, split out of `requireChecked` so both read it
  the same way; for a pending market any failed check is final (`final`), not retried after a minute.
- **Opening** locks the pending row (`FOR UPDATE SKIP LOCKED`) and calls `engine.createMarket` inside that
  transaction (as a savepoint), so a cancel can't race it and two settlers open it once.
- **Money:** nothing is held while it waits. The balance is checked when asked; the collateral is charged when it
  opens, and a creator who can no longer pay gets `failed` / `insufficient_balance`. Holding the collateral meanwhile
  would need a new ledger reason and account; not worth it for a wait of minutes. Only the check's compute is paid at
  once, from the creator's quota, as before.
- **Telling the creator:** a mail when it opens or fails (`sendMail`, only to a confirmed address), and its page
  `/create/<id>` polls `GET /pending-markets/{id}` every 5 s. The creator can cancel while it checks
  (`DELETE /pending-markets/{id}`); `GET /me/pending-markets` lists theirs.


## UI overhaul, issue #77 (2026-11-28)

Asked for directly; the issue's six SVG mockups are the requirement ("specs aren't very relevant anymore, use gh issues as guidance", the user, 2026-11-28). The hand-sketch PDF, which the issue calls the source of truth, could not be read in this session (see spec-questions.md). The choices, all inside the stack above:

- **The maths in one pure module.** `lib/forecast.ts` turns a problem's markets into a distribution of the solve time (an isotonic fit, linear between due dates) and 𝔼, and converts between beliefs and LMSR bets. `lib/staging.ts` sizes the trading widget's bets. Derivation: [forecast.md](forecast.md).
- **Cards are fed by three queries per list** (`server/cards.ts`): every market of the listed problems, each market's price a day ago (`pricesAt`), and a history sampled to 40 points (`priceHistories`: the last fill in each of 40 equal time slices, a window function). Each sparkline costs the same whatever the number of fills. The public equivalents are `GET /markets/{id}/history?points=` and `GET /problems/{id}/forecast` (invariant 1).
- **The ranking** (`GET /ranking?sort=&order=`) is one SQL query with CTEs over public-profile accounts: profit, ROI, win rate and volume from resolved markets only, and accepted proofs, rounded (amounts and ROI to two significant figures, win rate to tens of percent), with no count of trades or markets, which would show who traded in a market as it resolves. Balances and open positions stay private, as on profiles (#24, #47).
- **"Official verifier"** is `verifiers.official` (migration `0019_ui_overhaul`; `0017_verifier_official` before `main` was merged in): checked and maintained by the platform, set only by an admin (at registration, or `PUT /verifiers/{id}/official`). It is never inferred from the repository URL: GitHub serves a fork's commits under the parent repository's URL.
- **The trading widget sends one order per market**, each quoted on the live board and bounded by that quote, like every other order on the site. There is no atomic multi-market order: the engine locks one market row per trade, and a batch endpoint would need its own design.
- **Comment relevance** is `(1 + reactions + 2·replies) / (hours + 2)^1.5`, computed in the query and paged by offset like "Most replies". The search is an `ILIKE` with the wildcards escaped. It is fine at a problem's size; full-text search can come later.
- **One colour per market** (`lib/market-colors.ts`), the same in the chart, "Solved by …?", the plot, the widget and the trades table.
- `TradeBox` is gone: the widget buys and sells. `PositionsTable` keeps "sell".
- **Lean highlighting with Shiki** (MIT, `shiki` 4.6.0, 2026-11-28): it ships the official Lean 4 TextMate grammar (the VS Code extension's), which highlight.js and Prism don't have. It runs on the server (`server/highlight.ts`), with the JavaScript regex engine rather than the WebAssembly one so it works on Workers, and with fine-grained imports (one language, one theme) to keep the bundle small. The browser gets coloured tokens, no highlighter.
- **Scroll shading:** `ui/ScrollArea` overlays a shade at each edge with more content, measured with a `ResizeObserver` and the scroll position. Boxes whose markup we don't write (code and maths in Markdown, code blocks, dialogs) use the CSS utilities `scroll-shade-x`/`-y` instead: background covers that scroll with the content, over shadows fixed to the box.
- **Verifiers declare their versions at registration** (#79, replacing the hardcoded Lean version of #77): `POST /verifiers` takes `versions`, e.g. `{"lean": "v4.34.0-rc2"}` (at most 5; names `a-z0-9-`, plain version strings, `lib/verifier-versions.ts`), stored in `verifiers.versions` and never changed, like the commit. They come from the registration request rather than from a GitHub release, because the repository is private until launch and the platform has no GitHub credentials; for the Lean verifier the publishing workflow prints them from `toolchain.lock` at the commit it built. A verifier's page shows them, a third party's marked "declared by its author"; the card shows them for an official verifier only, as #78 showed the Lean version (#95's review). Reserved words (`latest`, `main`, ...) and values starting with `-` are refused, and the platform's slugs (`lean`, `lean-v<n>*`, `qed*`, `proofexchange*`, `official`, `admin`) are an admin's to give. All read through `cleanVersions`. Mathlib is not shown: the verifier doesn't fix it.

## Our own copy of repositories, browsable (issue #148, 2026-11-29)

- **A tar next to the bundle.** When a snapshot is taken, the fetch node (`executor/src/inspect.pl`, in its sandbox without network) and the local snapshotter (`server/snapshots/git.ts`) also make a browsable copy: a POSIX tar of the commit's text files (the rule of #78's line count: regular files of at most 1 MiB without a NUL in their first 8000 bytes), at most 20 MB of members. It is stored as `snapshots/<sha256>.files.tar` and its sha256 and size go in the fetch report (`sources`, optional: an older node sends none). Its first member, `qedmarket-index.json`, lists every file with why it isn't kept (link, name not UTF-8 or over 1024 bytes, large, binary, capped) and each kept file's offset, so a page reads one file with one range request. Every header field is fixed, so the copy's bytes depend only on the tree, and `tests/unit/source-archive.test.ts` checks that the Perl and the TypeScript make the same bytes. Tar rather than JSON: it holds exact bytes, and a person can download and unpack it.
- **Read through the verification Worker.** Only that Worker has the bucket's credentials, so the web Worker reads a range of a copy over its service binding (`Machines.readSources`, `verify-worker/sources.ts`, nothing but `snapshots/<sha256>.files.tar`, at most 2.1 MB at once). Elsewhere it reads the `SNAPSHOT_STORE` directly (`server/sources.ts`).
- **Shown as plain text only.** Names and contents are untrusted: the index is checked against its schema, a file is read only within its own range, React escapes it, and bidirectional controls (and in names, every control character) are shown as code points. A file's download is `text/plain`, `nosniff`, `Content-Security-Policy: sandbox`, `attachment`.
- **Under `snapshots/`,** as `<sha256>.files.tar`: the bucket lock keeps `snapshots/` (and `evidence/`) forever in production, so nobody can delete a copy; `work/` is deleted after 7 days. Older challenges and submissions get theirs from their stored bundle (`npm run sources:backfill`).
- **A plain file explorer,** like a web server's "Index of /": `/problems/<number>/source/<path>` and `/submissions/<id>/source/<path>`, built from the copy's index only, so a path names a stored file or a directory of them or nothing (404). Where only the module file was kept (`challenges.source`, cut at 512 KiB), it lists that one file.
- **Who sees a submission's files:** everyone once it passed; before, its submitter and admins (`lib/source-view.ts` `canSeeSubmissionSource`). Challenges' are public.

## The admin board reads `verify` as `app` (issue #81, 2026-11-29)

`/admin` and `GET /api/v1/admin/backend…` read the verification schema directly, as the web app's role `app`, with
read-only grants in `db/grants.ts`: `select` on `verify.archives`, and on `verify.nodes` every column but
`token_sha256` (a column grant, so even an injected query as `app` can't read a token's hash, and `select *` fails).
`app` already read jobs, runs, fetches, images, the outbox and cloud spend. It gets no new write.

- **Not a view:** a view would need a migration, and grants are applied after every migration anyway; a column grant
  is smaller and says the same.
- **Not a route on the verification Worker:** that Worker is the one with write access to `verify`. Asking it through
  `VERIFY` would add an RPC method, a second deploy to coordinate and a way into the more privileged role, to read
  data the web app may already read.
- **Recent alarms** are the outbox events that raise them, read back; alarms themselves are mailed and logged, not
  stored. Storing them would need a table.

## Pausing and voiding markets (issue #16, 2026-11-28; reviewed on #132, 2026-11-29)

An admin's remedies for a broken market, on any market (decided on #16; pen-test PF-04). Admins only
(`requireAuth(req, 'admin')`): `POST /markets/{id}/pause`, `/resume` and `/void`, each with a public `reason`,
`GET /markets/{id}/void/preview`, and `PUT /challenges/{id}/block` beside `PUT /verifiers/{id}/block`.

- **State:** `markets.paused_at`/`paused_by`/`pause_reason`/`paused_for` (`admin`, `verifier` or `challenge`) while
  paused; status `voided` (a new value of `market_status`) with `voided_at`/`voided_by`/`void_reason`;
  `challenges.blocked_reason` (migration `0019_market_pause_void.sql`). Every pause, resume, void and refused void is
  a row of `market_admin_events` (admin, action, reason), because `events` carries no payload; the same choice as
  #96's `account_ban_events`. `events` gets `market.paused`, `market.resumed`, `market.voided` and
  `market.void_refused`.
- **Pause:** `requireTradable` refuses quotes and orders with `409 market_paused`; `engine.resolve` returns `false`
  for a paused market, under its lock, and `settleDue` and a verdict's `resolvePassed` skip paused markets. Resuming
  moves the due date out by the pause's length if the pause began before it (M1ngXU's review), then calls
  `settleMarket`, which decides it as the verdicts so far would have. The web Worker's cron alarms
  (`market_paused_long`) once a day about a market paused for more than a day (`market-admin.ts`, `alarmLongPauses`).
- **Blocks** (real-yfprojects on #132): blocking a verifier or a challenge pauses each of its open markets that
  isn't paused already, with `paused_for` set to what was blocked; unblocking resumes only those, and a market whose
  other half is still blocked stays paused under that block (`market-admin.ts`, `setBlock`). A blocked challenge takes
  no new markets (`challenge_blocked`, in `engine.createMarket`, so pending markets too). A blocked verifier still
  refuses submissions (#82), so its markets hold none; the due date moved out on resume gives provers the time back.
- **Held submissions:** submissions are per (challenge, verifier) pair, not per market, so "held" is decided per
  submission (`submissions.ts`, `fateOf`): its run waits while every open market it counts for (on its pair, due at
  or after it was made) is paused; it runs if one of them isn't. A held submission is `queued` with `held_at` set and
  no run in the compute queue at all; `releaseHeld` starts its run when that changes (on resume, and every minute
  from `finishSnapshots` for those that waited for room). If every market it counts for was voided, it ends as
  `couldnt_finish` with reason `market_voided`, without a run. A submission whose run had already started ends the
  same way (`endVoidedRuns`); the web app's role can't stop a queued or running job (`db/grants.ts`), so that run goes
  on and is paid for, and the outbox ignores its verdict, as it records verdicts only on submissions still waiting
  for one. A held submission takes one of its account's ten places for open runs. A pause or resume and the start of
  a submission's run take the same advisory lock of the pair (`engine.lockPair`), so neither can miss the other.
- **Void** (`engine.voidMarket`, M1ngXU's review and real-yfprojects's decision on #132): every order is reversed.
  Each account's stake is the sum of its orders' costs (buys minus sells), plus the collateral for the creator. A
  positive stake is paid back in full; a negative one, a realised gain, is taken back as far as the account's balance
  goes. The maker holds the collateral plus every net, so what it can't pay is exactly what couldn't be taken back:
  the treasury (`house:treasury`, a house account made when first needed) pays that shortfall. So two accounts
  wash-trading gain nothing, and everyone ends as if the market had never been, except gainers who spent their
  gain. The admin sees the shortfall first (`void/preview`) and must accept it (`maxShortfallMicro`), else
  `409 void_shortfall`. An admin who traded in the market or opened it is refused (`admin_has_stake`) and the attempt
  is recorded as `void_refused`. Lock order: market, positions in account order, then every account it moves money
  for, the maker and the treasury, in id order.
- **The treasury's balance:** grants still mint (`accounts.ts`), so the treasury starts at 0 and a covered shortfall
  takes it below 0. The sum of all balances stays what was granted; the treasury's negative balance is what the
  gainers kept. Once a genesis mint funds the treasury, this is an ordinary debit.
- **UI:** a banner with the reason on the problem page for each paused or voided market, the trade box says so, and
  admins get Pause/Resume and Void under the trade box (`MarketAdmin.tsx`); the void's `ConfirmDialog` shows what it
  moves and, in red, a shortfall the treasury would pay, and is disabled for an admin with a stake.
- **API compatibility:** `pause`, `voided` and `held` are optional in the schemas, and the OpenAPI description lists
  the changes of 2026-11-29 (the `voided` status, the fields, the error codes and endpoints).

## Mail to holders and followers (issue #94, 2026-11-28)

- **What:** a mail when markets of a problem resolve, to the accounts that held shares in one of them or follow the
  problem. Recipients are filtered as for mentions: `accounts.market_mail_opt_in` on (default on), not banned, not a bot
  or the house, a confirmed address; asked when the mail is grouped and again just before it is sent. One mail per
  account per problem for the markets that resolved together, however many of them it held.
- **No mail when a proof is submitted** (decided on PR #116): it would let junk submissions mail every holder, and it
  tips traders off before the verdict. A proof that passes resolves its markets, and that mail carries the news.
- **Queued in the transaction:** `engine.resolve` writes a `market_mails` row (migration `0019`), at most one per market,
  with who held it (resolving zeroes positions, so that is only known there). A rollback leaves nothing to send. The
  engine never reads follows.
- **Grouped, then delivered** by `server/market-mails.ts` `sendMarketMails`, at the end of every cron tick and of
  `Verdicts.arrived`:
  - the waiting rows of each problem get one `mail_id`, and one `market_mail_deliveries` row per recipient, in one
    SQL statement (holders and followers, filtered), however many holders;
  - that row is unique per (mail, account) and written before anything is sent, so two senders can never mail anyone
    twice; a sender claims it (counting a try) before sending;
  - each run sends at most 50, the next pending ones, so a large mail goes out over several runs;
  - a failure is per recipient: the others go on, and its delivery is tried again on a later run, three times in
    all, then `failed`; a claim older than ten minutes counts as a crash and is tried again;
  - finished mails are deleted after a week.
- **Budget:** per recipient and kind of mail, `market-mail:resolution:<account>` (20, refilled over a day); over it the
  delivery is skipped.
- **Untrusted text:** `sendMail` takes control characters out of every header value of every mail. A problem's title
  goes through `untrustedText` (`lib/mail-html.ts`): one line, cut to a fixed length, and URL-like text broken
  (`evil[.]com`), so neither our renderer nor a mail client links it.
- **Unsubscribe without signing in:** each mail links `/unsubscribe?token=…`; the token is the account id and an
  HMAC-SHA256 of it under `BETTER_AUTH_SECRET` (`server/unsubscribe.ts`, Web Crypto). Opening the page changes
  nothing (mail scanners open links); its button posts to `POST /api/v1/mail/unsubscribe?token=…`. The mail also
  carries `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), pointing at that
  endpoint, so a mail client's own unsubscribe button works in one click.

### BM25 first; Workers AI prepared but disabled (2026-11-28, #26)

The user selected BM25 now and preparation for Cloudflare embeddings later, superseding the earlier automatic-informalization proposal. Search retains Postgres as the source of truth: indexed term postings provide actual BM25 (not `ts_rank` relabeled), and pgvector halfvec storage prepares optional Qwen3-Embedding-0.6B retrieval via the web Worker's AI binding. Existing authored descriptions and statements are indexed without generating prose. Source-change triggers invalidate derived data; the existing minute cron rebuilds it. Defaults are `SEARCH_DEFAULT_MODE=bm25` and `SEARCH_EMBEDDINGS_ENABLED=false`, so neither query nor background inference is active. Rollout, limits and reversal: [search-rollout.md](search-rollout.md). No remote deployment or live model benchmark is implied.

**2026-11-28 search experiment:** the [live source-target pilot](search-experiment-results/README.md) favors Qwen for further evaluation but does not justify changing the keyword default or enabling automatic RRF. Existing authored prose remains optional; no generated summaries are required. Production flags are unchanged.

## UI changes from the design review of 29 November (issue #171, 2026-11-29)

- **Currency: the imaginary dollar, `12.50 $𝕚`.** The amount, a no-break space, then `$𝕚`: the dollar sign says the number is money, 𝕚 that it is play money. One place: `CURRENCY`, `CURRENCY_SPACE` and `withCurrency` in `lib/format.ts`. (First written `$12.50𝕚`; changed to the suffix form the same day.) It replaced 𝕚 alone (#77/#78), which people didn't read as money.
- **One trade box, Polymarket's shape.** `app/problems/[slug]/TradeBox.tsx`: one market, Buy/Sell, Yes/No at their prices, an amount with quick adds, one Trade button, through the same `useQuote`/`useOrder` as the positions table (bounded by the quote shown). It sits in a sticky column beside the description, statement and charts, under "Solved by …?" when there are several due dates. The belief plot (`TradingWidget`) is kept, in a dialog ("Estimate the timeline"), for trading several due dates at once.
- **One page for every market.** `/` lists every market (search, tags, sort, status, 50 a page) after the viewer's positions and the problems they follow; `/markets` redirects there with its query. The default order is "Recently active": trending is an inner join on the markets that moved, so it can't order a full list.
- **Headline A/B test through Umami tags.** `lib/headline.ts`: a fair coin per new visitor, kept in the `headline` cookie, and the Umami script gets `data-tag="headline-a|b"`, so every hit of that visitor carries its arm and bounce rates compare by tag in Umami's dashboard. No new service, nothing personal stored.

- **Every button is the kit's `Button` (or a kit control built on Radix).** The trade box uses `Button` (`size="lg"`, added for it: full width, tall, 15px), `SegmentedControl` (`size="lg"`, in `OUTCOME` colours) for Yes/No and `Tabs` for Buy/Sell; quick adds are `subtle`/`sm`. Share links are `ShareButtons` in `components/ShareDialog.tsx`, a `Button asChild` per service in its colours, used by the share dialog and the first-trade screen (X and LinkedIn). The raw `<button>`s left are not actions in a row of buttons: reactions, table cells and rows, the P&L toggle, a thread's fold rail.
- **Trades are Activity, beside Discussion.** As on Polymarket, the trade list left the chart's tabs (now History and Prediction) for a tab next to the discussion: `Comments` takes an `activity` node and sets its heading as two inline tabs in the section-heading style, the chosen one in ink. Both panels stay mounted (`forceMount`), so switching keeps a comment draft, a sort and the trades loaded. The problem's details (created, by, Report, the verifier) moved from under the trade box to under the charts: the trade box is sticky and rode over them.

## The Lean verifier in its own repository (issue #167, 2026-11-29)

**Decision (real-yfprojects):** the official Lean verifier moved to [theproofnetwork/lean-verifier](https://github.com/theproofnetwork/lean-verifier), with its history (`git subtree split` of `verifiers/lean-v2` and `verifiers/lean`). This replaces "in this repository rather than its own" of the 2026-11-21 code layout: since the redesign the platform treats it like any third-party verifier, with its own images, tags and workflow, and nothing here imports it.

- **Layout there:** `src/` (the verifier; the folder a registration names, since `RepoFolder` can't name a repository's root; `lean-v2/` until real-yfprojects asked for another name), `notes/` (its measurements: `lake-overhead.md`, `con-ron-measurement.md`, moved from here), `docs/` (for bettors: the format of challenges and submissions, tricks and exploits) and `toolchain/` (was `verifiers/lean`: `toolchain.lock`, `provision-toolchain.sh` and the tool-build recipe). The Dockerfile builds from the repository's root.
- **What stays here:** `verifiers/README.md` (writing a verifier) and `verifiers/tools/local.py`, which belong to the platform's contract. `tree-digest.sh` and `git-jail.sh` moved to `contract/`: they are the reference of the tree digest the executor and the platform compute, not part of the verifier.
- **Coupling, one way:** the verifier's CI checks out this repository's `main` (sparse: `verifiers/tools` and `platform/src/verify-worker/machine.ts`) to run its manifest with `local.py` and to test that every group fits `MACHINE.capacity`. That test was `machine.test.ts` here; this repository no longer reads anything of the verifier. `main`, not a pinned commit, because a release is registered with the platform as it is now.
- **Images and tags unchanged:** `ghcr.io/theproofnetwork/lean-build` / `lean-check`, tags `lean-v2-*`. Already registered verifiers keep their locator (this repository, its commit, `verifiers/lean-v2`); the commits still exist here.
- `verifier-tools.yml` tests `local.py` here with a plain Ubuntu root file system, instead of the Lean `check` image.
- **Open PRs moved:** #162 and #117 were ported there with their commits (lean-verifier#1, #2) and merged; their `architecture.md` and `progress.md` lines are kept here.
- **The README there is for bettors** (real-yfprojects): what a verdict guarantees and what it doesn't, how a check works, why it can be trusted, what is still trusted. Statement faithfulness is the bettor's job, so the tricks page leads with misleading statements.
