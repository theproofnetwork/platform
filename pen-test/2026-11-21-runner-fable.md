# Runner pen-test, 2026-11-21 (Fable 5.2)

- **Target:** `runner/` at `58aac5e`. Runner source is unchanged in `7f0f841`, where `verification/` was removed.
- **Proofs of concept and regression tests:** kept locally, not in this repository (folders `resource-limits/`, `network-isolation/`, `api/`, `regress/`, each with a `run.sh`). Ask Max if you need them.
- **Exercised for real:** the Docker adapter's container flags, the live HTTP API (auth, validation, body limit, idempotency), and verdict mapping for hostile or broken verifiers.
- **Code review only:** the AWS adapter (not built yet), the Lean prepare/check orchestration (not written yet), cost accounting for a paid provider.

## Summary
No way was found to get a pass without a genuine proof. The API surface and the verdict logic held up. The remaining risk is per-run machine isolation: the only implemented adapter (Docker, development only) leaves it out, and the future AWS adapter must get it right.

## Threat model
A submitter controls only the submission locator: repo URL, commit, sha256, module. The platform supplies the verifier reference per market (commit, folder, image digest).

Data flow:

```
platform --HTTP + Bearer--> API --> SQLite store --> service (N concurrent, FIFO)
  --> run_once: create machine -> prepare (network) -> tamper check (sources.json vs locators)
      -> check (no network) -> parse verdict.json -> destroy -> cost/evidence
```

Providers: `fake`, `docker` (`Isolation::None`, development only), `aws` (not built).

## Findings

### M1 (medium): no process limit, so a fork bomb can take down the host
- **Where:** `runner/src/docker_commands.rs:43-69`. Neither step passes `--pids-limit`.
- **Impact:** Lean elaboration runs submitter code during the build. A submission, or a buggy verifier, can exhaust the host's process table. On the Docker adapter this takes down the whole box and every run on it. On a VM the guest kernel limits the damage, so there it's hardening.
- **Evidence:** confirmed by proof of concept. `resource-limits/run.sh` started 3,004 processes without hitting a limit.
- **Fix:** add `--pids-limit` to both steps.
- **Regression test:** `regress` `pids_limit_is_enforced`, which fails until fixed.

### M2 (medium): no disk quota on `/work` and `/out`
- **Where:** `runner/src/docker_commands.rs:52-69`. They are plain bind mounts with no size limit. `GET /v1/limits` advertises `diskGb: 150`, but nothing enforces it.
- **Impact:** a submission can fill the host disk.
- **Evidence:** confirmed by proof of concept. It wrote 200 MiB to `/out`, directly onto the host disk.
- **Fix:** put a size limit on the writable area, and have every adapter enforce the advertised `diskGb`.
- **Regression test:** `regress` `writable_mounts_have_a_size_cap`, which fails until fixed.

### M3 (medium): `prepare` network access depends entirely on the provider, and repo URLs may point at internal hosts
- **Where:**
  - In `runner/src/docker_commands.rs`, only the `check` step gets `--network none`; `prepare` has unrestricted network access.
  - `runner/src/contract.rs:88`: the `RepoUrl` pattern `^https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?…` accepts `169.254.169.254`, `localhost`, private ranges and any port.
- **Impact:** `submission.git.repoUrl` is the one attacker-controlled field that reaches a network fetch. If the AWS adapter's allowlist is wrong, or doesn't explicitly block the EC2 metadata address `169.254.169.254`, a submission can point `prepare` at it and steal machine credentials, or reach internal services. Only `https://` is accepted, so `file://`, `ext::` and ssh URLs are already ruled out.
- **Evidence:** confirmed by proof of concept for the adapter's behaviour. `network-isolation/run.sh`: with the `prepare` flags the container reaches a canary container; with the `check` flags it can't.
- **Fix:**
  - In the runner itself, reject repo URLs pointing at link-local, loopback, private or metadata addresses, and unusual ports. This is a second line of defence.
  - In the AWS adapter's network rules, block outgoing traffic to `169.254.0.0/16`.

### L1 (low): reported `costCents` can exceed the advertised `maxCostCents`
- **Where:** `runner/src/run.rs:71-99`. The billed duration runs from machine creation to destruction, including the tamper check, and none of that counts against the per-step time limit. It is then compared with `max_cost_cents(time_limit)`.
- **Impact:** on a paid provider, a run can cost more than announced. The platform reserves budget based on `maxCostCents`, so spending drifts above the budget over many runs. No effect on the Docker adapter, which costs 0 cents per hour.
- **Evidence:** code review only.
- **Fix:** include machine start and teardown time in `maxCostCents`, or cap the billed duration at `time_limit`.

### L2 (low): a dependency advisory in code that has since been removed
`verification/` pulled in `esbuild <=0.24.2` through `drizzle-kit` (GHSA-67mh-4wv8-2f99, moderate, dev server only). The code was removed upstream in `7f0f841`, so no action is needed. `cargo audit` was not run; add it to CI.

### What held up (confirmed with proofs of concept in `api/`)
| Input | Result |
|---|---|
| Missing or invalid Bearer token | `401` |
| Missing idempotency key | `400` |
| Malformed JSON | `400 invalid_job` (AC11, stable codes) |
| Unknown field (`deny_unknown_fields`) | `400 invalid_job` |
| Bad `RepoUrl` | `400 invalid_job` |
| 8 MiB request body | `413` (axum's 2 MB default applies) |
| Same idempotency key, same job | one run: `201`, then `200` (AC10) |
| Same idempotency key, different job | `409` |
| Verifier reports tampered sources | `couldnt_finish/tampered` (AC7) |
| Verifier crashes, writes garbage, no verdict or no `sources.json` | `verifier_error` (AC9), never a forged pass or reject |
| Verifier tries the network during `check` | no network |

## Spec and architecture gaps
1. **The step most likely to produce a false pass doesn't exist yet.** F-004 has no prepare/check entrypoint or Dockerfile, only sandboxed scripts. Nothing yet turns `/in/job.json` into `THEOREM`, `CHALLENGE_MODULE`, `SOLUTION_MODULE` and `ALLOWED_AXIOMS`; `write-comparator-config.sh` reads them from environment variables without saying who sets them. That is exactly where a false pass would come from:
   - the wrong module gets compared;
   - the submitter influences the theorem name or the axiom list;
   - the submission overrides the toolchain or Mathlib through its own `lean-toolchain` or lakefile.

   Audit this code when it is written.
2. **The runner trusts `job.verifier.image` completely.** It runs the digest as given and doesn't check that the image was built from `verifier.git` and `folder`. The platform must guarantee that the digest is the market's pinned verifier and never influenced by a submitter. This should be stated as an explicit rule.
3. **The tamper check trusts the verifier's own `sources.json`.** The runner never hashes the fetched code itself. That's correct within the trust model, and should be documented as a deliberate choice.
4. **`allow_unisolated` (`runner/src/service.rs:53`) is the only guard** keeping the Docker adapter, which shares the host, away from untrusted jobs. Given M1–M3, running Docker with `allow_unisolated` in production would let a submission take over the host. Consider requiring a stronger "development machine" marker.

## Not tested
- **AWS adapter isolation:** the outgoing-traffic allowlist, metadata blocking, a separate kernel per VM, termination and the sweeper. Needs the adapter, which isn't built.
- **Real Lean false-pass cases:** extra axioms, a statement mismatch, a toolchain override. Needs the F-004 image (entrypoint, Dockerfile, prebuilt Mathlib).
- **`cargo audit`:** not run.
