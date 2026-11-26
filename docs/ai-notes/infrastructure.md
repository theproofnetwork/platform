# Infrastructure as code: what is missing for a functional setup

> **History.** The old stack (`runner/`, `verifiers/lean`, `docker-compose.prod.yml`) was removed on 2026-11-25. What runs now: [backend-redesign.md](backend-redesign.md).

Maintained by the AI. A gap analysis and proposal (2026-11-21), from reading the repo: nothing here is built or on the [roadmap](../specs/roadmap.md). Diagram: [04-infrastructure.md](diagrams/04-infrastructure.md). It is the foundation for [staging.md](staging.md): the same code should provision persistent staging and disposable copies.

**Written before the backend redesign** ([backend-redesign.md](backend-redesign.md)): it describes the old stack.

## Short answer
**Almost none of the infrastructure is code today.** What exists as code: the Dockerfiles, a production compose file, a deploy script, one manually triggered deploy workflow, and the runner's *run-time* AWS provisioning (a fresh VM and firewall per run, created through the AWS SDK). Everything underneath is manual or undecided: the hosts, DNS and TLS, the AWS account setup (permissions, network, budgets, machine image), the image registry, secrets, CI, backups and monitoring.

**Tools (chosen, [below](#tool-decisions-2026-11-21)):** OpenTofu for the cloud and edge, cloud-init and docker compose for hosts, GitHub Actions for CI, GHCR for images, SOPS with age for secrets; Packer later.

The fastest path to something functional is, in order: **CI and a registry with image builds**, then **the AWS substrate for the runner** (with the runner packaged), then **the host and the edge**, with **backups, secrets and monitoring** next, and the staging copies reusing the same modules.

## What "functional" should mean
A person with the repo and the credentials can, without tribal knowledge:
1. **create** every environment from nothing (cloud, DNS, host, runner substrate) with commands from the repo;
2. **build and publish** every artifact from a commit (app, tools, runner, verifier images) and know their digests;
3. **deploy** a commit to any environment, and roll back;
4. **rotate** any secret;
5. **restore** from a backup into a fresh environment;
6. **tear down** an environment and know nothing is left running and billing;
7. see **the same behaviour** in staging and production: the same images and the same configuration structure.

## What exists today (checked in the repo)
- **Images:** `platform/Dockerfile` (targets `app` and `tools`), `verifiers/fake/Dockerfile`, `verifiers/lean/Dockerfile` (a multi-stage build that compiles Mathlib), and a test Dockerfile for the leanvfy suites. No runner image.
- **Services:** `platform/docker-compose.prod.yml` runs Postgres, the app, a `tools` profile (migrations) and a `verification` profile (the F-005 worker), behind the host's Traefik. No `ops`, backup or runner service.
- **Deploy:** `platform/scripts/deploy.sh` (build on the host, migrate, start) and `.github/workflows/deploy.yml`, which is **manual** (`workflow_dispatch`), joins a Tailscale tailnet and runs a forced-command SSH key on the host. Its header still says `qedmarket.com`.
- **CI for the runner only:** `.github/workflows/runner.yml` runs on pushes and pull requests that touch `runner/` or `verifiers/fake/`: format, clippy, all tests (the Docker tests run for real against the fake verifier), a check that the published schemas are up to date, `cargo audit`, and a check that a release build refuses the Docker provider.
- **The runner's AWS provider** is wired into `main.rs` (`RUNNER_PROVIDER=aws`) and live-tested in `eu-north-1`. It creates one instance per run with its own security group and destroys it afterwards (tag `proofexchange-runner`). At startup it **discovers** the default VPC and subnet, the latest Ubuntu 24.04 AMI, and its own public IP (for SSH ingress); since 2026-11-21 it no longer reads GitHub's git ranges, because nothing is fetched during a run; the machine size is a preset (`free-plan` or `standard`). Machines are swept by tag at startup and every 10 minutes while idle, and terminate themselves after 410 minutes. Per the pen-test it uses IMDSv2 only, hop limit 1 and no IAM role on the instance.
- **A least-privilege IAM policy as a file:** `runner/aws-iam-policy.json` (read access, creating machines, tagging only while creating, and changing or deleting only resources tagged `proofexchange-runner`). The IAM user that uses it is still created by hand.
- **No** Terraform, OpenTofu, Packer, Ansible, Pulumi, cloud-init for hosts, or CI for the platform, the Lean verifier or image builds.

## The gaps, by layer

| # | Layer | Today | Missing | Tooling to consider |
|---|---|---|---|---|
| 1 | **CI** | the runner has CI (`runner.yml`); the one other workflow is a manual deploy | CI for the **platform** (typecheck, lint, unit and Postgres integration tests, OpenAPI and migration checks), the **Lean verifier** (build and the leanvfy suites) and **image builds**; branch protection | GitHub Actions |
| 2 | **Images and registry** | app and tools images are built **on the production host**; the Lean image is built on a developer's machine; no registry decided (the examples use `ghcr.io/theproofnetwork/…`) | a registry; build workflows on push or tag; verifier images built from the commit and pushed **by digest**, with the digest registered in `verifiers` (an admin step today); a rule to never delete a digest a market uses; **a runner Dockerfile**: the runner's README says `docker build -t proofexchange-runner runner`, but no `runner/Dockerfile` is committed (only a `.dockerignore`) | GHCR or ECR; GitHub Actions with a build cache (the Mathlib build is long) |
| 3 | **Production host** | `ben-docker-1`, owned by Benedict: a shared Traefik in `~/proxy`, Umami in `~/ops`, Tailscale, a forced-command script. Open question: our own Hetzner VM or his host | host provisioning in code (OS hardening, Docker, Tailscale, users, firewall, Traefik, the compose stack, cron); a decision on who owns it | OpenTofu for the VM, network and volumes; cloud-init, or Ansible if the host grows |
| 4 | **Edge: DNS, TLS, WAF** | Cloudflare, configured by hand (acceptodds' settings); an Origin CA certificate on Traefik | the zone and records, SSL mode, the Origin CA, rate-limit and WAF rules, "no challenge pages for agents" ([agentready.md](agentready.md) FIND-01), no caching of `/api/*` | OpenTofu's Cloudflare provider |
| 5 | **Runner service** | `runner/Dockerfile` (pinned base images, build jobs capped); the `runner` service in `platform/docker-compose.prod.yml` (profile `verification`, on ben-docker-1, API only on the compose network as `http://runner:8090`), rebuilt by `deploy.sh`; secrets in `runner/.env.production` on the host (2026-11-23) | secrets still placed by hand; no OpenTofu for the AWS side (bucket, IAM, security groups are clicked) | OpenTofu for the bucket and IAM |
| 6 | **AWS substrate for the runner** | by hand: the account (on the **Free plan**, so the runner uses `m7i-flex.large`, 2 vCPU and 7 GB, not F-003's machine), an IAM user whose keys sit in an env file, the default VPC. The runner discovers its VPC, subnet, AMI, IP and git ranges itself, sweeps leftovers, and its machines terminate themselves after 410 minutes | the **account upgrade** to run the `standard` machine; creating the IAM user and attaching `aws-iam-policy.json` **in code**; **budget alarms** (the plan names $20 and $100); **service quotas** (the vCPU quota for on-demand instances; an `m7i.xlarge` is 4 vCPU, so concurrency may hit a low default on a new account: to check); a hard AWS-side spend cap beyond the runner's own limits; optionally a dedicated VPC instead of the default; the git-ranges list is read **once at runner start**, so a long-lived process keeps the list it started with | OpenTofu's AWS provider |
| 7 | **Machine image** | stock Ubuntu 24.04, **discovered as the latest by the runner**; cloud-init installs `docker.io` and the run pulls the verifier image at boot | a baked AMI with Docker (and optionally the pinned verifier image) to cut boot time and the per-run image pull; the runner would need a setting to use it instead of discovery; built in CI | Packer, or EC2 Image Builder |
| 8 | **Secrets** | `.env.production` on the host; GitHub repository secrets (Tailscale OAuth, the deploy key, known hosts); AWS keys in a local `runner/.env`; `.env*` is git-ignored | a store, injection at deploy, rotation, a say in who can read; short-lived credentials where possible (GitHub OIDC to AWS for CI, an instance role for a runner that lives on AWS) | SOPS with age, or SSM or Secrets Manager, or Doppler, 1Password, Infisical |
| 9 | **Backups and restore** | planned: a nightly `pg_dump` to the same disk for 14 days. **The production compose has no backup service, so none runs.** Losing the disk loses the data | the job, an **offsite** encrypted copy (R2 or S3), and a **restore into a fresh environment, tested** | a cron container, restic or pgBackRest or WAL-G; OpenTofu for the bucket and its credentials |
| 10 | **Evidence and file storage** | evidence is a Postgres table; R2 is "later" | the buckets (now including the submission snapshot bucket with Object Lock), lifecycle rules and scoped credentials | OpenTofu |
| 11 | **Observability and alarms** | Sentry's free tier, an uptime check on `/healthz`, JSON alarms on stderr (Loki is mentioned), Umami on the host; none of it is in the repo | uptime checks, alert routing, log shipping, alerts on stalled submissions, queue depth, runner failures and AWS spend | keep it small; providers exist for Sentry, Grafana and others |
| 12 | **State, access, policy** | none | a **remote state backend with locking and encryption**, a rule for who can apply, a plan on each pull request, drift detection; Tailscale ACLs and GitHub repository settings as code (optional) | an S3-compatible backend (S3 or R2) |
| 13 | **Environments** | dev compose is the database only; no staging | the same modules and images provisioning a persistent staging and disposable copies ([staging.md](staging.md)) | modules and workspaces, plus the stack script |

## The boundary: what code manages, and what the runner creates at run time
- **Long-lived substrate belongs in infrastructure code:** the network, IAM, budgets, quotas, buckets, DNS, hosts, the machine image, the registry.
- **Per-run machines and firewalls stay with the runner's SDK calls.** [architecture.md](architecture.md) rejected "Terraform per job", and that holds: jobs live for minutes. Infrastructure code provides the **guardrails around them**: IAM conditions on tags, quotas, budgets, the sweeper, and the configuration values the runner reads (AMI id, subnet, security group inputs, CIDRs).
- **Services on a host** stay docker compose plus the stack script. Kubernetes and Nomad were rejected as too much to operate, and nothing here changes that.

## Tool decisions (2026-11-21)
Chosen by the AI, which the project rules allow ([AGENTS.md](../../AGENTS.md): "You choose the tech stack"); recorded in [architecture.md](architecture.md#infrastructure-as-code-tool-choices-2026-11-21). The platform team can veto. Stars, licences, release dates and provider versions below were read from the GitHub API and the OpenTofu registry on 2026-11-21; survey figures are from secondary sources and marked.

### The picks
| Job | Pick | Not picked, and why |
|---|---|---|
| Declare cloud, edge, DNS, buckets, IAM | **OpenTofu** | Terraform (licence), Pulumi (runner-up, below), AWS CDK (AWS only), Crossplane (needs Kubernetes) |
| Where its state lives | an **AWS S3 bucket** with native locking, plus OpenTofu's state encryption | Cloudflare R2 (locking support unconfirmed), Terraform Cloud or similar (not needed) |
| Machine image (AMI) | the **stock Ubuntu image plus cloud-init**, as today; **Packer** later, when boot time hurts | baking now (no measured need) |
| Host configuration | **cloud-init** at first boot, then **docker compose** | Ansible (only if the existing, hand-managed production host stays), Kamal (later, for a plain VM) |
| Secrets in git | **SOPS with age** | a paid secrets service (not needed at this size) |
| CI and deploy | **GitHub Actions**, **OIDC** to AWS, Tailscale for the host (already used) | long-lived cloud keys in CI |
| Image registry | **GHCR** | ECR (adds AWS coupling; our verifier images should be public anyway) |

### How each was judged
| Tool | In one line | Licence, governance | Adoption | Activity (checked) | Extensibility | Verdict |
|---|---|---|---|---|---|---|
| **OpenTofu** | describe infrastructure in text files; `plan` shows the changes, `apply` makes them | MPL-2.0; a CNCF Sandbox project since 2025-04-23 | 30.9k stars; 3.6% of Stack Overflow 2026 respondents and about 12 to 19% of IaC practitioners *(secondary)* | v1.13.9 on 2026-11-05; a release about every 3 days (median of the last 30, mostly patch releases on several branches); pushed today | the same providers as Terraform, all current on its registry: `aws` 6.73.0, `cloudflare` 5.29.0, `hcloud` 1.70.2, `tailscale` 0.30.0, `github` 6.13.0; modules; providers written in Go; state encryption | **pick** |
| **Terraform** | the original, same language | BSL 1.1 (source-available), owned by IBM | 50.3k stars; 18.3% of Stack Overflow 2026, about 60% of IaC practitioners *(secondary)* | v1.17.2 on 2026-11-11; about every 7 days | the same providers; paid extras (HCP Terraform, Stacks) | no: the licence, and no feature we need |
| **Pulumi** | the same job, written in TypeScript, Python or Go | Apache-2.0, run by one company; last funding round October 2023, about $99M; its free plan was trimmed in September 2026 *(secondary)* | 25.9k stars; 2.0% of Stack Overflow 2026, 14 to 20% of IaC practitioners *(secondary)* | v3.277.0 on 2026-11-18; about every 6 days | real languages, unit tests, components; bridges Terraform providers; state can be self-managed (S3, local) at no cost | **runner-up** |
| **AWS CDK** | the same job, AWS only | Apache-2.0 | 13.0k stars | v2.278.0 on 2026-11-20 | AWS only; we also need Cloudflare, Tailscale and maybe Hetzner | no |
| **Crossplane** | provisioning through Kubernetes | Apache-2.0 | 12.3k stars | v2.4.3 on 2026-10-22 | needs a Kubernetes control plane, which we rejected | no |
| **Packer** | builds machine images such as AMIs | BSL 1.1, HashiCorp (IBM) | 15.8k stars | v1.16.2 on 2026-10-22; about every 39 days | plugins | **later** |
| **Ansible** | configures existing servers over SSH | GPL-3.0, Red Hat | 71.5k stars | v2.22.0 on 2026-11-02 | a huge module library; overlaps cloud-init plus compose | only for the existing host |
| **Kamal** | deploys Docker apps to plain servers over SSH | MIT, 37signals | 14.8k stars | v2.12.0 on 2026-06-18, pushed 2026-11-18 | has its own proxy, so it overlaps compose, Traefik and our deploy script | **not now** |
| **SOPS** | encrypts secret files so they can live in git | MPL-2.0 | 23.8k stars | v3.13.3 on 2026-07-23; about every 61 days; pushed 2026-11-16 | keys from age, cloud KMS or PGP | **pick**, with age |

**How to read it:** every tool here is actively developed, and none is at risk of being abandoned. What separates them is licence and governance, whether we already have what they add, and what they overlap with. OpenTofu's contributor figures ([CNCF page](https://www.cncf.io/projects/opentofu/): 7,936 contributors, down 12% on the year; 2,245 organizations, down 4%) include the history it was forked from (it starts in 2014), so I don't read the dip as a warning.

### What overlaps with what
The tools fall into groups, and **within a group you pick one**; across groups they work together.
- **Declaring infrastructure:** OpenTofu, Terraform, Pulumi, CDK, Crossplane.
- **Building machine images:** Packer, EC2 Image Builder.
- **Configuring and deploying hosts:** cloud-init with compose, Ansible, Kamal.
- **Secrets:** SOPS, a hosted secrets service, a cloud parameter store.

### OpenTofu or Pulumi: the real contest
1. **Governance.** OpenTofu has a neutral foundation and an MPL licence. Pulumi is a good open-source tool run by one company whose paid features and free tier moved this year.
2. **No provider advantage either way.** Everything we need is current on OpenTofu's registry (checked). Pulumi's equivalents are bridged from the same Terraform providers, so a provider's bugs (see the Cloudflare caveat) come along.
3. **Skills and examples.** HCL, the language OpenTofu and Terraform share, is the common currency: most documentation, modules and AI assistance target it, and people who write Rust (the runner) can review it.
4. **Size.** The substrate is dozens of resources. Declarative files are enough; Pulumi's strengths (loops, abstractions, tests in a real language) pay off at a larger scale.
5. **Switching later isn't a rewrite.** State import works both ways, and Pulumi now also reads Terraform state and HCL *(secondary)*.
6. **Where Pulumi would win:** if the platform team wants the infrastructure in TypeScript beside the app, sharing types and config. That is a fair reason. Pulumi with a self-managed S3 state is then an acceptable choice, and the rest of this plan doesn't change.

**Why not Terraform:** the same providers and language, but BSL-licensed and owned by IBM, and its extras (HCP Terraform, Stacks) are things we don't need. OpenTofu also has features Terraform's open binary lacks, state encryption among them *(secondary)*. Today the cost of choosing either is the same, which is why the licence decides.

### Caveats that change how we use them
- **The Cloudflare provider.** Version 5 is a rewrite generated from Cloudflare's API schemas. Cloudflare said about 15% of resources were affected at launch and promised stability for the most-used ones by March 2026; 5.29.0 is current (checked), and a team reported unexpected plan changes in January 2026 *(secondary)*. So: pin the version, manage only the zone settings, DNS records and rulesets we need, **import the existing configuration and require a clean `plan` before trusting it**, and fall back to the dashboard for anything that misbehaves.
- **State.** OpenTofu 1.10 and later lock S3 state natively (`use_lockfile`), with no DynamoDB table. S3-compatible stores need conditional writes for that, and I couldn't confirm that R2 has them, so the state goes in AWS S3 (versioned, encrypted, reached through an OIDC role). The bucket is created by a small bootstrap step.
- **Packer is deferred.** The stock image plus cloud-init works today; it adds minutes per run for installing Docker and pulling the image, which is fine for proofs that run for hours and matters for the quick statement check. When a measured boot time hurts, bake an AMI: Packer by default, EC2 Image Builder if the licence matters.
- **Ansible is conditional.** OpenTofu can't create a host that already exists. If production stays on the existing hand-managed host, Ansible (or a script) is how to bring it under code; on our own VM, cloud-init is enough.
- **No paid control plane.** Plans on pull requests and applies from GitHub Actions with OIDC cover what we need; Terraform Cloud, Spacelift and similar aren't required.

### What this does not settle
Hosting (our VM or the existing host), who owns the code, the AWS account structure and the domain name.

## Order of work (if scheduled)
**Phase 0: decisions.** Hosting (our VM or Benedict's), the domain name, who owns what, and the AWS account structure. (The tools are chosen above; the registry is GHCR.)
**Phase 1: CI, registry, images.** Test workflows; a registry; build and push workflows for the app, the runner and the verifier images; digests recorded. *Done when* a commit produces tested images with known digests without anyone's laptop.
**Phase 2: the AWS substrate and the runner.** An OpenTofu module for the IAM user and `aws-iam-policy.json`, budgets and quotas (and, if wanted, a dedicated network) with outputs for the runner's configuration; the runner packaged (the Dockerfile its README already assumes); later a Packer AMI. (The AWS provider and the sweeper already exist in the runner.) *Done when* a clean AWS account plus one command gives a runner that completes a real run, and `destroy` leaves nothing billing.
**Phase 3: the host and the edge.** A host module (VM, firewall, Tailscale, Docker, Traefik, the compose stack) and Cloudflare in code. *Done when* a new host serves the app from a commit and the old one can be thrown away.
**Phase 4: secrets, backups, monitoring.** A secrets store and injection; backups offsite with a tested restore; alerts for the failure modes that matter. *Done when* a restore into an empty environment is part of a routine.
**Phase 5: environments.** Staging and disposable copies from the same modules ([staging.md](staging.md)).

## Quirks found along the way
- **Names disagree:** the environment example uses `proofexchange.org`, the deploy workflow header says `qedmarket.com`, and `platform/` still carries the `qedmarket` name in several files.
- **Postgres 16 or 19?** The compose files run 16; [architecture.md](architecture.md) records 19.
- **The runner README refers to a file that isn't there:** `docker build -t proofexchange-runner runner` needs `runner/Dockerfile`, and only a `.dockerignore` is committed.
- **The runner runs on a smaller machine than F-003 says** (`m7i-flex.large`, 2 vCPU and 7 GB) because the AWS account is on the Free plan; `GET /v1/limits` reports what is in use. Upgrading the account is an infrastructure step.
- **Only the runner has CI.** The platform and the Lean verifier have none, and production images are built on the host, so a rollback depends on the host's image cache.
- **The runner needs read access to the snapshot bucket (2026-11-21):** its IAM policy now allows `s3:GetObject` on the submission snapshots (`snapshots/<sha256>.bundle`). The bucket, with Object Lock and a role for the platform to write it, is infrastructure nobody has created yet (row 10).
- **The Lean image is built on a developer's machine,** so its reproducibility is a claim until a CI build shows two identical digests.

## Open questions (for humans)
1. **Hosting:** our own VM (Hetzner or AWS) or Benedict's host? It decides what Phase 3 builds.
2. **Does the platform team accept OpenTofu,** or do they want the infrastructure in TypeScript (Pulumi)? The choice is made; this is the veto.
3. **Who owns infrastructure code:** the platform team for the host and edge, us for the runner substrate, or one repository for all of it?
4. **AWS account structure:** a separate account for the runner, and another for benchmark copies, would limit the blast radius and the spend. An Organization policy blocked EC2 calls at first (see the pen-test replies).
5. **Where do staging and benchmark copies run:** local Docker, a dedicated host, or AWS?
