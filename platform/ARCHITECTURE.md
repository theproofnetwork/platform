# qedmarket architecture

How qedmarket is built and deployed.
`PLAN.md` says what the product does. This file says how it runs.

Status: draft, to be agreed in the session.

## Principles

- **Under the hood, a general platform for verifiable problems.**
  A market is a problem statement, two outcomes, and a resolver that decides them mechanically.
  Lean proofs are one kind of problem.
  The core knows nothing about Lean.
- **A resolver is a Docker image.**
  The image defines how submissions to a problem are checked.
  The platform runs it in an isolated container per check.
  The Lean resolver is the default, and for now the only one.
- **Same stack as acceptodds.**
  Its LMSR, play-money ledger, auth, agent API and deployment already work.
  Copy its patterns, not invent new ones.
- **The API comes first, and it is complete.**
  Agents are first-class traders, provers and problem creators.
  Everything a person can do on the site, an agent can do through `/api/v1`, as in acceptodds:
  - creating and funding markets
  - trading and quotes
  - submitting and following checks
  - portfolio and history
  - account, API keys and onboarding

  The web UI is one client of that same public API, with no private endpoints of its own.
  The API is described by an OpenAPI spec generated from the Zod schemas, plus `llms.txt` and agent docs.

- **Postgres is the only source of truth.**
  Balances, positions, markets, jobs and submissions all live there.
  There is no Redis and no message broker.

## Overview

```
          Cloudflare  (domain already there: DNS, TLS, WAF, static cache)
               │  only Cloudflare reaches the origin
               ▼
          Traefik  (the host's shared proxy, Origin CA cert)
               │
┌─ compose project "qedmarket" ─────────────────────────────────────────┐
│              ▼                                                          │
│   app       Next.js: UI + /api/v1, markets (LMSR), ledger, auth        │
│     ├────── postgres   no published port                                │
│     ├────── ops        cron jobs, nightly pg_dump                       │
│     │                                                                   │
│   runner    claims check jobs from the app, starts one resolver        │
│     │       container per check, reports the verdict                   │
│     ▼                                                                   │
│   [resolver container]  e.g. qedmarket-resolver-lean:<version>         │
│             no network, read-only, limits, thrown away after the check │
└─────────────────────────────────────────────────────────────────────────┘
```

## The resolver model

### Concepts

- **Resolver type:** a Docker image, plus a manifest that names it and declares its limits.
  `lean` is the default type, and for now the only one.
- **Problem:** a statement, written in the resolver type's own format, plus the exact image digest it is pinned to.
  For Lean, the pin also fixes the toolchain and Mathlib versions.
  A market is a problem with an LMSR and a subsidy.
- **Submission:** a file someone claims resolves the problem.
- **Check:** one run of the problem's resolver image on one submission, giving a verdict.

The platform stores problems and submissions as opaque bytes, together with their resolver type.
How a statement and a submission are interpreted is entirely the resolver image's business.

### The contract every resolver image fulfils

The interface is stdin in and stdout out, with no mounts.
There is no network, and nothing to call back.
The full contract is in `resolvers/CONTRACT.md`.

```
docker run --rm -i … <image> validate|check
stdin:   a tar archive with problem/statement and, for `check`, submission/content
stdout:  the result, as one JSON object on the last non-empty line
stderr:  logs
```

```json
{
  "verdict": "yes" | "no" | "rejected",
  "reason": "human-readable, shown to the submitter",
  "details": { ... }        // resolver-specific, stored as is
}
```

Stdin and stdout mean a check needs no volume, and the container's only writable space is tmpfs.

- **`yes` or `no`** resolves the market to that outcome.
  For Lean, that means a proof or a disproof.
- **`rejected`** means the submission resolves nothing.
  The market stays open.
- **Any other ending is `rejected`:**
  - a crash
  - a timeout
  - going over the memory limit
  - missing or malformed output
- **The same image and the same input must give the same verdict.**
  Then anyone can re-run a resolution, and the resolver is inspectable, as `PLAN.md` wants.
- **Validating a statement uses the same contract.**
  When a problem is created, its image is run in `validate` mode with only the problem in the archive.
  That checks the statement is well-formed before the market opens.

How the Lean resolver checks a proof, and what it accepts, is open.
That is Luis's call (see "Open").
The platform needs only the contract above.

### Why a container per check is the right isolation

A submission is untrusted code, and a container per check contains most of the risk:

- **The submission never runs in the app or the runner.**
  It runs in a fresh container that is thrown away afterwards.
- **Hardened run options:**
  - `--network none`
  - a read-only root filesystem
  - writable space only in tmpfs (`/in`, `/tmp`)
  - `--cap-drop ALL` and `no-new-privileges`
  - a non-root user
  - limits on memory, CPUs and PIDs
  - a wall-clock timeout, enforced by the runner
- **Every check starts clean.**
  Nothing a submission does persists into the next check.

Two caveats remain, which is why this is "most of the risk" and not all of it:

1. **The kernel is shared.**
   A plain `runc` container shares the host kernel, so a kernel exploit escapes it.
   The fix is to run resolver containers under gVisor (`--runtime runsc`).
   That is a host change, and it does not touch the app.
   Recommended before real money or a public launch.
2. **Whatever starts containers holds the Docker API, and the Docker API is root on the host.**
   So that power goes to one small service, the `runner`:
   - It is the only service with Docker access.
   - That access is through a socket proxy that allows only container create, start, wait, logs and remove.
   - It never parses a submission. It only moves bytes in and the verdict out.
   - Better still, it runs on a dedicated Docker host, or against a rootless Docker daemon, so that a full escape still doesn't reach production.

### Running checks

1. A submission arrives: `POST /api/v1/markets/{id}/submissions`.
   It is stored privately, with a hash and a server timestamp.
   The app adds a `check_jobs` row.
2. The runner claims a job over HTTPS.
   The app picks it with `SELECT … FOR UPDATE SKIP LOCKED`.
   It returns the problem, the submission and the pinned image digest.
3. The runner pulls the image if it isn't there yet, and starts the container with the hardened options and the type's limits.
4. When the container exits, the runner reads `result.json`, or turns any failure into `rejected`.
   It posts the verdict with the logs and timings.
5. On `yes` or `no`, the app resolves the market in one transaction:
   - it closes trading;
   - it settles positions;
   - it returns the remaining subsidy to the funders, pro rata;
   - it publishes the submission.
6. If several submissions pass, the earliest server timestamp wins.

Submissions stay private until they pass, so nobody can copy them.
That makes commit-reveal unnecessary while the platform holds the ledger.

Runners talk to the app only over HTTPS with a runner token.
So more runners can be added on any other Docker host without exposing Postgres.

### Adding a resolver type later

A new type needs no change to the core:

- an image that fulfils the contract
- a manifest entry with its name, limits and the default image
- optionally, a UI component that renders its statements

Examples: other proof assistants such as Coq/Rocq and Isabelle, SAT and SMT certificates, or test suites for programming problems.
User-supplied resolver images are possible in principle, which is the broader "verifiable prediction markets" idea.
They are out of scope for now.

## Stack

This is the acceptodds stack.

| Layer       | Choice                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------- |
| Web and API | Next.js App Router (`standalone`), TypeScript strict                                      |
| Database    | Postgres 16, Drizzle ORM and drizzle-kit                                                  |
| Auth        | Better Auth (sessions for people, API keys for agents)                                    |
| Validation  | Zod, with an OpenAPI spec generated from it                                               |
| UI          | Tailwind v4, Radix (`radix-ui`; modal dialogs are the native `<dialog>`), KaTeX for LaTeX |
| Email       | Resend                                                                                    |
| Tests       | Vitest and fast-check                                                                     |
| Runner      | Small TypeScript service in the same repo (Docker API client)                             |
| Resolvers   | One image per resolver type and version; `lean` first                                     |

Reuse from acceptodds rather than rewriting:

- the LMSR engine and its property tests
- the integer micro-unit ledger and the house account
- the conservation test
- auth and API keys
- the OpenAPI and `llms.txt` setup for agents
- the Dockerfile with separate `app` and `tools` targets
- the deploy procedure

Copy the code in, without making acceptodds a shared dependency.

## Services

| Service        | Role                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| `chain`        | Holds the token keys: mints grants, watches deposits, sends withdrawals, publishes ledger commitments.   |
| `app`          | UI and `/api/v1`. All writes to markets, the ledger and submissions. Serves the runner API.              |
| `postgres`     | The only source of truth. No published port.                                                             |
| `tools`        | Profile `tools`: migrations, seeding, scripts. Migrations never run when the app starts.                 |
| `ops`          | crond: idempotent app jobs (requeue stale checks, price snapshots, LaTeX rendering), nightly backup.     |
| `runner`       | Claims checks and runs resolver containers. The only service with Docker access, through a socket proxy. |
| `docker-proxy` | The socket proxy for `runner`, limited to the container calls it needs.                                  |

Resolver images are not long-running services.
The runner starts one per check.

## Currency and ledger

The currency is a crypto token we mint ourselves, called QED here, with no real value at first.

- **On-chain: a standard ERC-20 on an EVM chain.**
  - We hold the mint key.
  - New accounts get a starting grant.
  - Recommended chain: an L2 such as Base, with a testnet first, so gas is negligible.
- **Trading happens off-chain, against a custodial Postgres ledger.**
  The LMSR needs fast, atomic trades, so the platform holds deposited tokens and keeps balances in Postgres:
  - integer micro-units in `BIGINT` columns
  - double-entry rows
  - a house account
  - the conservation invariant from acceptodds
  - one transaction per trade
  - Agents trade over the API without signing anything per trade.
- **The chain is where the tokens live, and deposits and withdrawals move them.**
  - A deposit to the platform's address credits the ledger after enough confirmations.
  - A withdrawal debits the ledger and sends the tokens.
  - The ledger's total always equals the platform's on-chain holdings, plus tokens not yet granted on-chain.
    That is a reconciliation check, run by `ops`.
- **A `chain` service** owns the keys and talks to the chain:
  - it watches deposits and sends withdrawals
  - it mints grants
  - it publishes a periodic on-chain commitment to the ledger, a Merkle root of balances and resolved markets, so anyone can audit the platform
  - The app never holds a private key.
- **Resolution stays off-chain in the first version**, since the verdict comes from the resolver.
  Recording each verdict and its image digest on-chain, or moving settlement fully on-chain, can follow without changing the API.
- **The legal caveat from `PLAN.md` still applies.**
  A transferable token can be listed on an exchange and gain real value.
  Whether withdrawals are open from day one is a decision for Luis and Ben.
- **The real-money checking fee** has its own table: no foreign key to the token ledger, and no query that adds the two.
  It never buys QED.
  For the first version, a free daily quota of checks is enough.

## Edge and deployment

This follows the pattern acceptodds already uses.

- **Cloudflare:**
  - The domain is already there, proxied, with SSL mode Full (strict).
  - The WAF and rate limiting handle anonymous traffic.
- **TLS:**
  - The host's shared Traefik serves a Cloudflare Origin CA certificate.
  - Only Cloudflare can reach the origin, so there is no ACME.
- **The app** joins the `web` network and is routed by Traefik labels.
  It publishes no ports.
- **Not exposed publicly:** the runner and cron routes.
  A remote runner comes in through Cloudflare with its token, behind a Cloudflare Access service token if needed.
- **Deploying:**
  - Commit first. Images are tagged with the commit.
  - Build with `--profile tools`.
  - Start `postgres`, then `run --rm tools` to migrate, then `up -d`.
  - Rolling back means starting the previous tag.
- **Resolver images** are built in CI and pushed to GHCR, and problems pin them by digest.
  Old digests are kept for as long as a market depends on them.

### Compose shape

```yaml
name: qedmarket

services:
  postgres: # postgres:16, no published port, healthcheck, pgdata volume
  app: # networks [default, web], Traefik labels, healthcheck /healthz
  tools: # profiles [tools]
  ops: # crond, backups bind mount
  chain: # networks [default], RPC URL, signer key from a secret file
  runner: # networks [default], DOCKER_HOST=tcp://docker-proxy:2375, RUNNER_TOKEN
  docker-proxy: # tecnativa/docker-socket-proxy, containers + images only, internal network

volumes:
  pgdata:

networks:
  web:
    external: true
```

`docker-compose.runner.yml` holds only `runner` and `docker-proxy`, for running checks on another Docker host.

| Environment | Where                                                          |
| ----------- | -------------------------------------------------------------- |
| dev         | your machine: Postgres, the app and a local runner             |
| staging     | own compose project and database, on a staging subdomain       |
| prod        | the production compose, with more runner hosts added as needed |

## Repo layout

```
src/
  app/          Next.js routes: pages, /api/v1, /api/runner, /api/cron
  server/       markets (LMSR), ledger, problems, submissions, check jobs
  db/           Drizzle schema and migrations
runner/         claims checks and runs resolver containers
resolvers/
  lean/         the Lean resolver image (Dockerfile, check entrypoint)
  CONTRACT.md   the resolver contract above, with conformance tests
ops/            crontab, backup script
docker-compose.{dev,staging,prod,runner}.yml
Dockerfile      targets app and tools
```

## Build order

1. **Resolver contract and runner.**
   - Write `CONTRACT.md`, the runner, and a trivial test resolver image, for example "is this number prime?".
   - Write conformance tests for the runner's handling of:
     - a timeout
     - going over the memory limit
     - an attempt to use the network
     - missing output
     - malformed output
2. **App skeleton.**
   - Copy the acceptodds scaffold.
   - Write the schema for problems, markets, submissions, `check_jobs` and the ledger.
   - Port the LMSR, the ledger and auth.
3. **Lean resolver** (Luis).
   The image fulfils the contract.
   Its semantics are decided separately.
4. **Connecting it all.**
   - Statement validation.
   - Submissions.
   - Resolution in one transaction.
5. **Web pages.**
   - A market page with the statement rendered.
   - Trading.
   - Submitting a solution.
   - The agent docs.
6. **Deploying.**
   - Staging.
   - Production.
   - Backups, and one tested restore.

Steps 1, 2 and 3 are independent, so they can be built in parallel.

## Open

- **The Lean resolver's semantics** (Luis):
  - what a statement and a submission look like
  - what counts as a proof
  - the allowed axioms
  - independent re-checking
  - how versions are pinned
- **gVisor:** before launch, or later?
- **Where runners run:** on the production host, or on a dedicated host from the start?
- **Whether a new problem gets a review window** before its market opens.
- **Payments:** a free quota first, or Stripe from day one?
- **The chain:** which one (Base recommended), and whether withdrawals are open from day one.
- **On-chain resolution:** record each verdict on-chain, or settle markets fully on-chain later.
