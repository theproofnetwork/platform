# Architecture

Maintained by the AI. Record the tech stack and each significant technical choice, with the reason.

## Infrastructure overview (2026-11-21)

Guiding rule from Tobias: the cheapest, most practical option, without being tied to one provider. Rows marked *proposed* aren't decided yet. Prices were checked on 2026-11-21; confirm them before signing up.

| Need | Status | Choice | Cost at the start |
|---|---|---|---|
| Database | decided | Neon Postgres, us-east-1 (section below) | $0 |
| Verification compute | designed | `Runner` interface; first adapter Hetzner Cloud (section below) | per run, ~€0.12 for an S run |
| App: web, agent API, live order-book updates, background workers incl. the verification orchestrator | *proposed* | One small Hetzner Cloud VM in Ashburn (near Neon us-east-1), Docker Compose. The VM keeps no state, so it can be rebuilt in minutes. | ~€5–15/month |
| Email (login codes, F-001) | *proposed* | Resend, behind a small mail interface. SPF/DKIM/DMARC on our domain, because university spam filters are strict. Switch to Amazon SES or Postmark if volume or deliverability requires. | $0 (3,000/month, max 100/day), then $20/month |
| DNS, TLS, CDN, DDoS protection, basic rate limiting | *proposed* | Cloudflare free plan | $0 |
| Object storage: exports, logs, Mathlib builds, off-site database backups | *proposed* | Cloudflare R2 (S3 API, no egress fees, so large exports can be published) | $0 up to 10 GB, then $0.015/GB-month |
| Job queue | *proposed* | A table in Postgres, no extra service | $0 |
| Error tracking, uptime checks | *proposed* | Free tiers (e.g. Sentry and an uptime pinger) | $0 |
| CI/CD | *proposed* | GitHub Actions in our own repo. Testing and deploying our own app is allowed under GitHub's terms. | $0 |

**Known gaps, acceptable for now:**
- **A single app VM has no redundancy.** Since it keeps no state, an outage lasts as long as a rebuild.
- **The orchestrator holds the Hetzner API token on the app VM.** It moves to its own machine once real money is involved.
- **Resend's limit of 100 emails per day** may be too low on launch day.

## Built to AgentReady v2.0 (2026-11-21)

**Choice:** The web layer follows [AgentReady v2.0](https://github.com/agentready-org/standard/blob/main/spec/spec.md). The requirement-by-requirement mapping is in [agentready.md](agentready.md).

**Constraints this puts on the stack:**
- **Every page is server-rendered.** Its content is in the initial HTML (AR-READ-01). The framework must support this. A client-only single-page app is ruled out.
- **Every page is also available as markdown** (`<link rel="alternate" type="text/markdown">`) and carries JSON-LD. Key facts also appear as visible text.
- **Fixed paths:**
  - `/robots.txt`: allow all, with the sitemap linked
  - `/sitemap.xml`
  - `/llms.txt`
  - `/.well-known/ai-catalog.json`
  - `/.well-known/oauth-authorization-server`
  - `/.well-known/oauth-protected-resource`
  - `/v1/…` for the API
  - `/mcp` for the MCP server (Streamable HTTP, with a server card)
- **Bot protection:** Cloudflare must never show agents a challenge page. Bot Fight Mode stays off. Rate limits answer with HTTP 429 and `Retry-After`.
- **SDKs (npm, PyPI) and a CLI** are generated from the OpenAPI description, not written by hand.

**Reason:** Tobias wants to max out the AgentReady score. Server rendering and not blocking agents are the two things the standard's studies found make agents fail outright, so they have to be decided before the framework is chosen.

## Database: PostgreSQL on Neon (2026-11-21)

**Choice:** Plain PostgreSQL, with no provider-specific extensions or features. It's hosted on Neon, region AWS us-east-1.

**Hosting:**
- **Cost:** Neon's Free plan now ($0, 1 GB storage, 100 compute-hours per project per month). At launch, the usage-based Launch plan ($0.106 per compute-hour, $0.35 per GB-month) ([pricing](https://neon.com/pricing), [limits](https://neon.com/faqs/free-plan-limits-and-quotas)).
- **Region:** Tobias doesn't mind where data is stored (2026-11-21). us-east-1 is Neon's default and sits next to cheap app hosting (e.g. Hetzner Ashburn). The app servers go in the same metro area.
- **Verification VMs can run anywhere.** Only the orchestrator talks to them.
- **Users are global.** Static pages and assets go through a CDN. EU users mean the GDPR applies, so Neon's data processing agreement must cover transfers to the US.

**Reason:** Tobias asked for the cheapest, most practical option.
- **Transactions.** An order book with balances needs strict transactions: matching, balance updates, and voiding all trades after a submission time in one step. PostgreSQL is the default for this.
- **Practical.**
  - Managed: no backups, upgrades or failover to run ourselves.
  - Free until launch.
  - A copy of the database for each pull request (branching) makes previews and migration tests easy.
  - Scale-to-zero costs nothing while nothing happens. Turn it off at launch to avoid cold starts.
- **No lock-in.** It speaks the standard Postgres protocol and works with `pg_dump`, so we can move at any time.
- **Close to the app.** The database must sit next to the app servers, because each page load makes many database queries.
- **To check before launch:** how far back Neon can restore on our plan. The off-site backups below cover the gap either way.

**Rules:**
- **The database is never reachable from verification VMs.** Only the orchestrator writes verdicts.
- **Off-site backups.** A daily `pg_dump` plus WAL archive goes to S3-compatible storage at a *different* provider, so we can leave the database host at any time.
- **Development and tests use a local PostgreSQL** of the same major version, never a mock.

## Proof verification runs behind a provider-independent runner interface (2026-11-21)

**Choice:** The platform never calls a cloud provider directly. A verification job goes through a small `Runner` interface. Each provider is an adapter that implements it.

**Reason:**
- Tobias doesn't want to be tied to one provider.
- Prices and availability change. Hetzner's CCX prices rose sharply in 2026, and its CCX types showed "currently unavailable" when checked.
- Proofs on the scale of the Riemann Hypothesis need more than some providers offer.
- Context: [spec-questions.md](spec-questions.md#proof-verification-2026-11-21).

**How it's split:**
- **The job is provider-neutral.**
  - Input: the market's pinned leanvfy commit, the submission (repo, commit, module) and the tier, given as vCPU, RAM, disk and time limit.
  - Output: the verdict (passed / rejected / couldn't finish), logs, and the export hashes.
  - leanvfy's scripts run unchanged inside the VM. They don't depend on GitHub (checked: no script outside the tests uses GitHub-specific settings).
- **What a `Runner` adapter must do:**
  - Create a VM that meets the tier's requirements, from stock Ubuntu 24.04.
  - Allow outgoing traffic only to the git hosts while fetching, then block all outgoing traffic.
  - Run the job over SSH, copy out the results, and destroy the VM.
  - Report its cost per hour.
  - An adapter that can't block outgoing traffic at the provider level, or can't give each job its own kernel, must not be used for untrusted jobs.
- **Machine setup comes from a script, not provider images.** A fresh VM is prepared with leanvfy's hash-pinned toolchain setup, plus the market's Mathlib build from our own storage, checked by hash. Provider snapshots may serve as a speed-up only, never as the source of truth.
- **Storage uses the S3 API.** Exports and logs go to S3-compatible storage (Hetzner Object Storage, AWS S3, Cloudflare R2 and MinIO all provide it).
- **The queue, budget and tier logic belong to the platform,** not to any adapter.
- **The machine never changes the verdict.** A tier maps to the smallest machine that meets it, and any provider's machine must give the same verdict.

**Adapters:**
- **First:** Hetzner Cloud, plus a local VM adapter for development and tests. Having two from the start keeps the interface honest.
- **Later:** AWS EC2 for more than 192 GB RAM, and our own servers with Firecracker microVMs for the base load.
- **Not an adapter:** a leanvfy attestation from the prover's own GitHub run is a separate input path. The platform only checks the attestation; it doesn't run anything.

**Rejected:**
- **Kubernetes or Nomad with sandboxed containers:** too much to operate at this stage.
- **Terraform/OpenTofu per job:** built for long-lived infrastructure, awkward for VMs that exist for minutes.
