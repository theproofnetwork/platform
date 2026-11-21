# Architecture

Maintained by the AI. Record the tech stack and each significant technical choice, with the reason.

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
