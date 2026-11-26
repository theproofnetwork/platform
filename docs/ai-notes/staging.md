# Staging: controlled copies of the whole stack

> **History.** The old stack (`runner/`, `verifiers/lean`, `docker-compose.prod.yml`) was removed on 2026-11-25. What runs now: [backend-redesign.md](backend-redesign.md).

Maintained by the AI. A proposal (2026-11-21), split out of [benchmark.md](benchmark.md): nothing here is built or on the [roadmap](../specs/roadmap.md). Diagram: [01-services.md](diagrams/01-services.md#4-environments-staging-and-disposable-copies-proposed).

**Written before the backend redesign** ([backend-redesign.md](backend-redesign.md)): it describes the old stack.

## The idea
(The code that would provision the hosts, cloud accounts and images underneath is a separate gap: [infrastructure.md](infrastructure.md).)

Any environment is a **controlled copy of the entire stack**, started from a commit by one command, with known data and controlled behaviour, and thrown away when done.
- **Staging** is a long-lived copy (behind a password, for demos and integration checks).
- **A benchmark run** is a short-lived copy, one per run or one reset to a baseline per run ([benchmark.md](benchmark.md)).
- **A CI smoke check** is another one.

One mechanism for all three means what we test is what we deploy, and a run can be repeated by anyone from the commit and the config.

## What "the whole thing" is, and what a copy can use (checked in the code)
| Part | What it is today | Fit for a copy |
|---|---|---|
| **Postgres** | `postgres:16` in compose (`architecture.md` records 19; the compose files still say 16) | yes; settle the version so copies and production don't diverge |
| **App** (UI, `/api/v1`, auth) | Next.js, image target `app`, one tag per commit | yes, but it sets `NODE_ENV=production`, see below |
| **Migrations, seed, token minting** | the `tools` image (`db:migrate`, `db:seed`, `token:mint`) | yes |
| **Verification worker** (F-005) | the `tools` image running `npm run verification`; reads `RUNNER_URL`, `RUNNER_API_KEY`, `VERIFICATION_BUDGET_CENTS`, `VERIFICATION_INTERVAL_MS` | yes |
| **Runner** (F-003, Rust, SQLite) | not in any compose file, and **no Dockerfile is committed** (its README assumes one); `RUNNER_PROVIDER` is `aws` (production) or `docker` (development builds only, with `RUNNER_ALLOW_UNISOLATED=1`); the fake adapter is test-only | **needs work** |
| **Verifiers** | `verifiers/fake/` image exists; the Lean image is in progress (F-004) | fake now, Lean later |
| **Mail** | an in-process outbox, but only outside production; sign-up and sign-in now depend on mail (codes and links), through Resend | **needs a switch**, see below |
| **Agent board** | planned ([a2a.md](a2a.md)) | add as a service when it exists |
| **Traefik, Cloudflare, basic auth** | production edge only | not part of a copy |

## What stands in the way
1. **No compose file runs the whole thing.** `docker-compose.dev.yml` is the database only (the app runs on the host; its comment says staging runs the app in a container, but there is no staging file). `docker-compose.prod.yml` is bound to the host's Traefik: an external `web` network, labels, a site-wide password. The runner isn't in either.
2. **The runner can't be started in a copy.** No Dockerfile is committed, and there is no way to select a fake provider with scripted outcomes. Real runs need either Docker (the `docker` provider, development builds and trusted verifiers only) or AWS (which a copy must never use).
3. **Mail.** The app image sets `NODE_ENV=production`, and `mail.ts` refuses to drop mail in production without `RESEND_API_KEY`. A copy needs a mode that logs mail (or a mail sink) without pretending to be production. This matters more now that sign-up and sign-in work by emailed code or link ([F-001](../specs/features/F-001-login.md)): a benchmark that creates accounts through the UI needs to read those mails.
4. **The clock.** `createMarket` accepts a `now`, but the trade path checks the due date with `Date.now()` (`platform/src/server/engine.ts`), so time can't be controlled. Short real due dates (minutes) work without a change; a fast-forward clock needs one injected.
5. **Parameters.** Dev publishes a fixed port (55442) and a fixed database; prod publishes none. Two copies at once need distinct project names, ports, databases and secrets.
6. **No fast reset.** `db:seed --reset` works but re-runs the whole seed; restoring a snapshot of the seeded baseline is much faster.
7. **Web sign-in isn't needed for agents,** and shouldn't be depended on: benchmark agents use API tokens (`token:mint`, or the tokens the seed prints), and the seed creates accounts directly. Sign-up is limited to allowed institution domains (`platform/config/institution-domains*.json`, baked into the image), so a copy that signs people up through the UI needs test domains in that list.

## Design
### One command
A script (shell or Make; the choice is the platform team's) wrapping `docker compose` with a per-copy project name:

| Verb | Does |
|---|---|
| `up <name>` | picks a commit (default `HEAD`), builds or pulls its images, starts Postgres, runs migrations, seeds, starts the app, the worker and the runner, waits for health, and prints the base URL and the admin and agent tokens |
| `snapshot <name>` / `reset <name>` | saves the seeded baseline (a template database or a volume copy) and restores it in seconds |
| `logs`, `exec` | for debugging |
| `down <name>` | stops it and deletes its volumes |

Options: `--commit`, `--runner fake\|docker`, `--seed <profile>`, `--ports`.

### Compose layout
A base file shared by every environment, with overrides: production adds Traefik labels, the external network and basic auth; a copy adds loopback ports, generated secrets, mail logging and the runner. Per-copy `.env` generated at `up`. No external networks, health checks everywhere, `--wait` on start. This restructures files the platform team owns.

### Runner modes
| Mode | What it is | Use |
|---|---|---|
| **fake** | the Rust runner with a fake provider whose outcomes are scripted (by repository name or commit pattern: pass, reject, timeout, infrastructure error, disagree) | market dynamics and injection benchmarks: instant, free, deterministic |
| **docker + fake verifier** | the real runner and the real HTTP path, with `verifiers/fake/` | pipeline checks and CI |
| **docker + Lean** | small Lean problems with the real verifier image | statement-faithfulness benchmarks where a mutant must really be proved; needs F-004 |
| **aws** | never in a benchmark copy | |

The fake provider and the runner's Dockerfile are small changes in our own code.

### Control knobs
Existing environment variables cover most of it: `STARTING_BALANCE_MICRO`, `MIN_SUBSIDY_MICRO`, `API_RATE_LIMIT_BURST`, `API_RATE_LIMIT_PER_SECOND`, `VERIFICATION_BUDGET_CENTS`, `VERIFICATION_INTERVAL_MS` (set low in a copy; the default is 10 s). To add: the clock, the scripted-outcome map, a seed profile for a benchmark (markets, accounts and statements chosen by the scenario).

### Reproducibility
Images tagged by commit, the seed's fixed random number generator, scripted outcomes, a baseline snapshot. Every result records the commit, the config and the seed, so anyone can recreate the copy.

### Isolation and safety
- No production credentials, no cloud credentials, no real email. A copy can't reach anything real.
- Loopback ports, or a password if it must be reachable; per-copy secrets generated at `up`.
- Teardown deletes the volumes.
- The benchmark harness's model API keys live with the harness, never in the copy.

### Where it runs
- **A laptop or a developer machine** for one copy.
- **CI** for the smoke check: Docker is enough for the fake modes.
- **A dedicated host** for many parallel copies (distinct project names and ports) and for heavier Lean runs.
- **Persistent staging** is the same mechanism with `--persist` and a password.

### Who owns what
- **Platform team:** the compose layout, the mail switch, the clock, the seed profile, the script (their code and their deployment).
- **Us:** the runner's Dockerfile and fake provider, the verifier images.
- **The benchmark owner:** the harness, which only needs the copy's base URL and tokens.

### Order of work (if scheduled)
1. A compose file for a copy (Postgres, app, worker) with migrations and seed, and the mail switch.
2. The runner image and the fake provider.
3. Snapshot and reset, and the clock.
4. The Docker and Lean modes.
5. A CI smoke check.
6. The harness ([benchmark.md](benchmark.md)).

## Open questions (for humans)
1. **Who builds it, and does it go through the platform team,** since it restructures their compose files?
2. **Postgres 16 or 19?** Compose and the architecture note disagree.
3. **Is a fast-forward clock worth a change in the engine,** or are short real due dates enough?
4. **Where do benchmark copies run,** and who pays for it?
5. **Is staging public?** A public copy with play money, where anyone's agents can practise, would double as a community testbed. Out of scope unless wanted.
