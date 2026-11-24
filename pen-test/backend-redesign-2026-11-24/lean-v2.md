# Lean verifier v2, contract, CI, infra: findings (tester BL, head a27d4c1)

## Run summary

**Built and ran**
- Both Lean images from `verifiers/lean-v2/Dockerfile` (`build` 3.7 GB, `check` 319 MB). No published image exists: `ghcr.io/theproofnetwork/lean-build` answers DENIED to an anonymous token request, and the workflow only publishes on `workflow_dispatch`. The images hold Lean 4.34.0-rc2, comparator, nanoda, eink0rn and lean4export but no Mathlib, so building took a few minutes and about 4 GB. I did not build Mathlib.
- `verifiers/lean-v2/test/test_verifier.py` end to end on this machine, with the images unpacked and the steps run in bubblewrap by `test/local.py`. This is **not gVisor**; the executor path was not exercised from here.
- My own attack tests in the same harness, kept outside the repo under `scratchpad/br-lean-work/` (`attack.py`, `attack2.py`, `size.py`).
- `contract/examples` and the Lean manifest (`make_manifest.py` output) validated against `contract/*.schema.json` with `jsonschema` (Draft 2020-12).
- The schemas regenerated from `platform/src/lib/contract` with zod 4.6.7 and compared byte for byte.
- Read all of `verifiers/lean-v2`, `contract/`, `executor/src/contract.rs`, the five workflows and all of `infra/`.
- Credentials: none found in the files I read (patterns for private keys, AKIA, ghp_, github_pat_, re_, cfut_, xox). Account id, zone id, Zero Trust team name and CA certificate id are identifiers, not secrets.

**Not tested**
- Real `import Mathlib`: needs a Mathlib build (hours, tens of GB). Size effects were extrapolated from synthetic packages (BL-1).
- gVisor, the executor and the platform path for these steps. Behaviour that depends on how the executor kills leftover processes or treats output files was checked only in bubblewrap.
- Anything in `infra/` or the workflows beyond reading: tofu, aws, wrangler and Actions were never run, as required.
- A real kernel "deep recursion" proof (BL-3): I could not produce one. The exporter did not finish at 100,000 nested terms.

**Test results**
- `test_verifier.py`: **26 passed, 0 failed, 0 skipped** (181 s).
- Contract: manifest, lease example and report example validate. Schemas are fresh (identical to a regeneration).
- My attack tests: BL-1, BL-2 and BL-6 reproduced; the rest were negative results (see "Verdict logic").

**Counts by severity:** high 1, medium 4, low 6, info 3.

**Top 3**
1. BL-1: the executor reads JSON outputs only up to 256,000 bytes, the manifest and Worker allow 1,000,000, and the Lean `plan.items` list reaches 262,815 bytes at about 2,500 imported modules. A proof that imports most of Mathlib cannot be verified.
2. BL-2: `check_challenge` never runs a kernel, so a challenge whose source plants an ill-typed definition passes, and an honest submission is then rejected with `kernel_rejected`. Reproduced.
3. BL-5: the AWS budget action only denies `RunInstances` on actual cost, which AWS reports hours late, and nothing caps the number of machines.

---

## Findings

### BL-1 JSON outputs are capped at 256 KB by the executor but 1 MB by the contract, and Lean's `plan.items` outgrows 256 KB
- **Severity:** high (blocks the main use case; it fails safe, as `couldnt_finish`)
- **Where:** `executor/src/job.rs:28` (`MAX_JSON_BYTES = 256_000`) and `:195-205` (`read_json`); `platform/src/lib/contract/index.ts` (`MAX_JSON_BYTES = 1_000_000`, `Items.wants` up to 20,000 entries); `verifiers/lean-v2/make_manifest.py` (`out("items", 1, json=True)`); `verifiers/lean-v2/build/plan.py` (every needed module is written twice: its olean path in `wants` and its name in `value.modules`).
- **Steps:**
  1. Build the images (above) and unpack them to `BUILD_ROOTFS` and `CHECK_ROOTFS`.
  2. Run `scratchpad/br-lean-work/size.py N`. It makes a dependency package with N modules (paths like `Dep/Algebra/Group/Subgroup/Mod00001`), a root module that imports them all, and a submission that imports the root. It runs the real `plan` step and prints the size of `/out/items`.
- **Expected / actual:**
  - Expected: a JSON output that the manifest allows (up to 1,000,000 bytes) is accepted by the node.
  - Actual: the node refuses any JSON output over 256,000 bytes.
  - Measured `plan.items` size: N=300: 18,015 bytes. N=2,500: **262,815**. N=9,000: **945,315**.
  - About 105 bytes per module. `import Mathlib` pulls in on the order of 9,000 modules (Mathlib, Batteries, Aesop, Qq, ...), so it lands between the two caps and may exceed even the 1 MB one.
  - When the node refuses the file, `job.rs:195-205` ends the step with `limit: output`. The step is not a check and has no `rejectOnFailure`, so the run presumably ends as `couldnt_finish` (platform outcome path not run from here).
- **Evidence:** `PLAN items bytes 262815 modules 2500`; `PLAN items bytes 945315 modules 9000`. The notes in `docs/ai-notes/backend-redesign.md` report only 17 Batteries modules, 43 Mathlib modules and `Mathlib.Tactic.Linarith`, all far below the threshold.
- **Suggested fix:**
  - Use one constant, taken from the contract, on both sides, and add a test with a 1,000,000-byte JSON output.
  - Shrink the list: drop `value.modules` (derive it from `wants`), or send module names only and let `dep.py` derive the olean paths. That roughly halves the size.
  - Longer term, make `plan.items` a file (not JSON) and give the fan-out only a small list, or raise the manifest cap and the executor together.

### BL-2 `check_challenge` doesn't run a kernel: a challenge can make every honest submission fail with `kernel_rejected`
- **Severity:** medium (high if a rejection costs the submitter something)
- **Where:** `verifiers/lean-v2/make_manifest.py` (`check_challenge` has `ask`, `plan`, `deps`, `build` and `check("challenge", ...)`, which only runs `comparator --compare` on the export against itself); `check/check.py:54-70`.
- **Steps:**
  1. Challenge source:
     ```
     import Lean
     open Lean Elab Command
     run_cmd liftCoreM do
       withOptions (debug.skipKernelTC.set · true) do
         addDecl (Declaration.defnDecl { name := `f, levelParams := [], type := mkConst ``Nat, value := mkStrLit "x", hints := .abbrev, safety := .safe })
     theorem target : f = f := sorry
     ```
  2. Submission: the same prelude plus `theorem target : f = f := rfl` (what anyone gets by copying the challenge and filling in the proof).
  3. Run `scratchpad/br-lean-work/attack2.py` (it uses the repo's own harness).
- **Expected / actual:**
  - Expected: `check_challenge` declines the challenge because its export isn't valid, or the submission is not blamed.
  - Actual: the challenge passes (steps run: `ask, plan, build, challenge`) and the submission ends as `('rejected', 'kernel_rejected')`.
- **Evidence:** `TRAP RESULT ('rejected', 'kernel_rejected')`. The `lean` log says `while replaying declaration 'f': (kernel) declaration type mismatch, 'f' has type String but it is expected to have type Nat`. `comparator` says `The statement matches`.
- **Why it matters:** a market creator can set a trap nobody can win. The same path exists without the trick whenever the challenge's own export is unsound for another reason, because the challenge export is "fixed for good" and is never replayed.
- **Suggested fix:** add the Lean kernel (ideally eink0rn too) to `check_challenge` on the challenge export, with `sorryAx` allowed, and decline the challenge on any kernel rejection that isn't the sorry. Add this case to `test_never_counts_a_bad_challenge_against_a_submission`.

### BL-3 Kernel limits are declined only when the message starts with `(kernel) ...`, but replay errors start with `while replaying declaration`
- **Severity:** medium (code reading plus one observed message; not reproduced end to end)
- **Where:** `verifiers/lean-v2/check/check.py:62-66`.
- **Steps:**
  1. Read `lean()`: `re.match(r"\(kernel\) (deep recursion|deterministic timeout|excessive memory|interrupted)", message)` decides `decline` against `reject`.
  2. In the BL-2 run, `error_of()` returned `while replaying declaration 'f':\n(kernel) declaration type mismatch...`. So the text the check looks at starts with the wrapper, not with `(kernel)`.
- **Expected / actual:** a valid proof that only exceeds the kernel's stack, time or memory in the check sandbox should be `decline` (`kernel_unsupported`). If a limit error is wrapped like every other replay error, `re.match` fails and the result is `reject / kernel_rejected`, which counts against the submitter.
- **Suggested fix:** use `re.search`, or strip the `while replaying declaration '...':` line first, and add a test (a low `ulimit -s` in the test sandbox may be easier than a very deep term; my attempt with a nested term did not finish exporting at 100,000 levels).

### BL-4 The archive store has no real cap, and each job can fan out to 100 x 4.9 GB
- **Severity:** medium (cost; bounded by the submitter's quota)
- **Where:** `platform/src/server/compute/archive.ts` (`cleanArchives`: `if (total <= maxBytes || now - a.usedAt < IDLE_MS) break;`, `IDLE_MS` 3 days, `ARCHIVES_MAX_BYTES` 100 GB); `make_manifest.py` (`deps`: `forEach max 100`, `out("archive", 4900, grows=True)`); `platform/src/lib/contract/expand.ts` (`MAX_STEPS` 512).
- **Steps (by reading; not run):**
  1. A submission's `plan` output is untrusted by design, and `item.key` is any JSON. A different `key` gives a different archive key (`archiveKey`), so an attacker can mint new archives at will.
  2. One `verify` run can list 100 items, each leased as its own group (2 CPU, 6 GB, 20 GB disk) and each allowed to upload a 4.9 GB archive: up to about 490 GB per run.
  3. The cleaner stops at the first archive used less than 3 days ago, even when the total is over the 100 GB cap, so nothing is evicted for 3 days.
- **Expected / actual:** a store cap that holds; actual: it holds only for archives older than 3 days. Also, 100 groups can be leased on separate nodes, which is what the autoscaler then sizes for.
- **Suggested fix:** evict the oldest archive when over the cap even when it is young, but never one a run in progress reads; limit the archives one account can create per day; cap the sum of a run's archive bytes, not only each one.

### BL-5 The AWS budget doesn't stop spend, only new starts, and only after billing catches up
- **Severity:** medium
- **Where:** `infra/aws/runner-budget.yaml`, `infra/aws/runner-nodes.yaml`.
- **Details:**
  1. The action attaches a Deny on `ec2:RunInstances` to the scaler user. It doesn't stop or terminate machines that are already running. `TerminateInstances` stays allowed (good), but nothing calls it.
  2. The budget triggers on ACTUAL cost. AWS Budgets works from billing data refreshed only a few times a day, so a runaway spends for hours before the action fires. There is no FORECASTED notification, only one ACTUAL alert at 50 % and the action at 100 %.
  3. `ScalerPolicy` limits instance types, subnet, tags and volume size, but nothing limits how many instances the scaler may start. The ceiling is the account's EC2 vCPU quota. A buggy autoscaler or a leaked key can run 100+ `m7i.2xlarge` (the subnet is a /25) until the budget data catches up.
  4. The budget is the whole account's cost (no tag filter) although it is named `proofexchange-nodes`. It counts EBS, data transfer and public IPv4 charges too, none of which the Deny stops.
  5. As far as I know AWS does not undo an applied budget action at the start of the next month, so the scaler may stay blocked until someone detaches the policy by hand. Worth checking, and worth a README note if true.
- **Suggested fix:** set the EC2 service quota low (for example 4 instances), add a FORECASTED alert and a lower ACTUAL threshold, make something terminate idle nodes by tag when the action fires (a scheduled sweep with `TerminateInstances` only), and give the nodes an idle self-shutdown (`InstanceInitiatedShutdownBehavior=terminate` plus a timer).

### BL-6 A different Lean toolchain is a hard rejection, not a decline
- **Severity:** low (the README says "`fixedToolchain` isn't enforced")
- **Where:** `check/ask.py:30-33` (only a hint is printed), `make_manifest.py` (`build` has `rejectOnFailure: build_failed`).
- **Steps:** run `attack.py A.test_toolchain_mismatch` (a package with `lean-toolchain` v4.9.0 and source that doesn't build on 4.34).
- **Expected / actual:** a package made for another Lean version is told so up front (an `invalid_package` with both versions, or a decline); actual: `('rejected', 'build_failed')`, with only `hint: the submission is made for leanprover/lean4:v4.9.0, this verifier is Lean v4.34.0-rc2` in the log.
- **Suggested fix:** reject with `invalid_package` and a message that names both versions, so it reads as a rule and not a proof failure. Note that a dependency that doesn't build on this Lean ends as `couldnt_finish`: the same cause is treated two ways.

### BL-7 `lean-verifier.yml` gives every PR run `packages: write`, and any branch can publish
- **Severity:** low
- **Where:** `.github/workflows/lean-verifier.yml` (job-level `permissions: packages: write`; the `Publish` step has `if: github.event_name == 'workflow_dispatch'` and no branch guard).
- **Details:**
  - Test and publish are one job, so the token that can push to `ghcr.io/theproofnetwork/*` is present while PR code (the Dockerfile and `verifiers/**` from the PR) builds and runs. Fork PRs get a read-only token, so this concerns same-repo branches.
  - `workflow_dispatch` can run on any branch and publishes `lean-build` and `lean-check` tagged with that commit, plus a manifest with their digests. Registering an image is a separate platform step, so the effect is limited, but `deploy.yml` guards on `refs/heads/main` and this doesn't.
- **Suggested fix:** split `publish` into its own job with `needs: test`, `if: github.ref == 'refs/heads/main'` and `packages: write` only there.

### BL-8 Actions are pinned by tag, and `deploy-dev` runs repository code with a token on any ref
- **Severity:** low
- **Where:** all workflows (`actions/checkout@v4`, `actions/setup-node@v4`, `actions/cache@v4`, `tailscale/github-action@v3` in `deploy.yml`); `.github/workflows/deploy-dev.yml`.
- **Details:**
  - Clean: no `pull_request_target` or `workflow_run`; no `github.event.*` interpolated into `run:`; `permissions: contents: read` by default everywhere.
  - `deploy-dev.yml` is `workflow_dispatch` only (not on every push), and the token goes only to the two deploy steps. But it runs on whichever ref is chosen, and `npx vinext-cloudflare` and `npx wrangler` run from that ref's freshly installed `node_modules`. Anyone who can dispatch on a branch can therefore get `CLOUDFLARE_DEV_TOKEN` (dev Workers editor) by changing a dependency. Add `if: github.ref == 'refs/heads/main'` or a protected environment, as `deploy.yml` does.
  - `tailscale/github-action@v3` is third-party and receives an OAuth secret in `deploy.yml`; pin it to a commit.
  - `executor.yml` runs PR code as root on the runner with `sudo` (fine on an ephemeral GitHub VM with no secrets) and downloads `runsc` and `crane` with checksums (good).

### BL-9 `infra/cloudflare`: forever-locked evidence, one shared agent token
- **Severity:** low
- **Where:** `infra/cloudflare/environment/main.tf` (`cloudflare_r2_bucket_lock.files`, `cloudflare_zero_trust_access_service_token.agent`), `infra/cloudflare/prod/main.tf` (`keep_forever = true`).
- **Details:**
  - `evidence/` is locked with `Indefinite` retention in prod. `make_manifest.py` makes `build.export` (up to 2 GB) part of each verification's evidence, so every verification can leave up to 2 GB that nobody can ever delete, including content a submitter chose. The code comment says it can't be undone. Consider a retention period, or keeping only a digest of the export.
  - One `agent` service token opens both the members-only web host and the Postgres route (dev). One leaked secret gives both. It expires after 720 h, after which the next `tofu apply` has to renew it.
  - Good: the state is encrypted with a passphrase, secrets are `sensitive` variables, never in git.
  - The prod web host is a personal `*.yannick-funke.workers.dev` name (the file says it is still to be decided).

### BL-10 Dependencies can name any public host, not only GitHub
- **Severity:** low
- **Where:** `verifiers/lean-v2/px.py` (`URL`), `platform/src/lib/contract/index.ts` (`Sources`), `executor/src/contract.rs` (`FetchLease::host`), `executor/src/net.rs`.
- **Details:** the pattern allows `https://<any host or IP literal>/<path>`. The node refuses private and reserved IPv4 ranges (and resolves the name itself), so there is no SSRF into the VPC or to the metadata address. Still, one verification can ask for 100 repositories from arbitrary public servers, so a node can be used as a git client against third parties. The platform's own snapshots are GitHub only (`snapshots/git.ts`). If other hosts are wanted, say so; otherwise restrict `px.URL` and the `Sources` schema to the allowed hosts.

### BL-11 `__pycache__/*.pyc` files are committed
- **Severity:** low
- **Where:** `verifiers/lean-v2/__pycache__/px.cpython-310.pyc`, `verifiers/lean-v2/test/__pycache__/{local,test_verifier}.cpython-310.pyc`.
- **Details:** compiled Python from the author's machine (3.10; the images run 3.12). The Dockerfile copies only `px.py` and the step scripts, so they don't reach the images, but they are noise, can go stale, and are compiled code in a repository. Delete them and add `__pycache__/` and `*.pyc` to `.gitignore`.

### BL-12 No step has a time limit
- **Severity:** info
- **Where:** `make_manifest.py` (`limits: {"pids": 1000}`, no `seconds`); `contract/manifest.schema.json` allows `seconds`.
- **Details:** all time is bounded by the payer's wallet (the lease's `paidForMs`), not per step. `nanoda`, `eink0rn` and `lean` on a pathological but valid export can each burn the whole slice, and a hung `plan` or `deps` does the same. The `comparator` and `challenge` checks on an export of up to 2 GB are bounded only by the 4 GB memory limit (they read both exports into memory). Consider `seconds` for the checks and the cheap steps (`ask`, `plan`).

### BL-13 `infra/postgres`: sound, a few small things
- **Severity:** info
- **Good:** no host port beyond `127.0.0.1`; `pg_hba` rejects the superuser over the network and anything non-TLS; TLS 1.3 only; SCRAM; three non-superuser roles; `REVOKE CONNECT ... FROM PUBLIC`; dev and prod on separate Docker networks.
- **Details:**
  - The comment in `docker-compose.yml` says the tunnel token "does not show up in `docker inspect`". The args don't, but `env_file` values (`TUNNEL_TOKEN` and the four database passwords) are in the container's `Config.Env`, so any member of the `docker` group on the VPS can read them.
  - `setup.sh` makes the CA key without a passphrase (`-nodes`). The README says the nightly backup copies `./secrets`, so the CA key, passwords and tunnel tokens go into the backup. Say where it goes and that it is encrypted.
  - Server certificates last 825 days with nothing to remind anyone; images are pinned by tag, not digest (`postgres:19.0`, `cloudflared:2026.10.7`).

### BL-14 `infra/aws/runner-nodes.yaml`: small things
- **Severity:** info
- **Good:** no ingress, egress 443 only, IMDSv2 required, no `iam:PassRole`, `TerminateInstances` and `CreateTags` limited by tag, no access key in the template.
- **Details:**
  - `ec2:Owner: amazon` allows any Amazon-owned AMI, including Windows ones that cost more per hour; pin the AMI id or a name pattern.
  - The IMDS hop limit isn't constrained (`ec2:MetadataHttpPutResponseHopLimit`). Harmless without an instance profile, but say so in a comment.
  - Security groups don't filter DNS to the VPC resolver, so isolation of an untrusted step from the network rests on the executor, not on the SG.

---

## Verdict logic: what I checked (negative unless listed above)

- **26/26 own tests pass**, including hostile `.lake`/`.olean`/`.ilean`/`.olean.private` files (rejected in the submission and challenge, removed in dependencies), `skipKernelTC`, `native_decide`, `axiom`, `sorry`, another meaning of a definition, a dependency changed by the submission, hostile code below an honest package getting its own archive, options in the archive key, kernel exit codes, and a bad challenge never counting against a submission.
- **Compiled code from a repository.**
  - `.olean`, `.ilean`, `.ir` and `.lake` paths are refused or removed in `ask.py` and `px.unpack`. Other build products (`.so`, `.a`, `.o`, `.c`, `.hash`, `.trace`) are accepted: `attack.py A.test_other_extensions` gives `('passed', 'ok')`. That has no effect on trust, because everything a package's code can do already happens in `plan`, `deps` and `build` (a lakefile or `#eval` can run anything), and the result is judged only by comparator and the kernels on the export. So "Nothing compiled is taken from a repository" is true for oleans but loose for native code; "can't affect a verdict" is the accurate claim.
  - A lakefile with `script`, `precompileModules` and `moreLeanArgs := #["--load-dynlib=..."]` and a committed `.so`: the run ended `('rejected', 'disallowed_axiom')` for a `sorry` proof, the normal verdict. I did not confirm that the library was loaded.
  - A symlink in the sources (`Link.lean -> /proc/self/environ`, `dir -> /in`): `('passed', 'ok')`. `ask` refuses symlinks for the files it reads; the rest reaches only the sandbox's own files.
  - A process that outlives `lake build` and rewrites `/out/export` in a loop: still `('passed', 'ok')`. In bubblewrap everything dies with the main process. Even a forged export can't change a verdict, since every kernel replays it and comparator compares it with the challenge's. What I could not test is whether the executor kills the whole sandbox when the main process exits (executor tester).
- **Toolchain override:** `elan` isn't in the image and `lean-toolchain` is only a hint, so a package can't pick its toolchain (BL-6 for the consequence).
- **Axioms:** fixed at `propext`, `Quot.sound`, `Classical.choice` for comparator and nanoda; `check_challenge` allows `sorryAx` in the challenge only. A per-market list is under "Not yet" in the README. `--paranoid` isn't used, but the old `verifiers/lean` also ran the same three kernels (Lean, nanoda, eink0rn); v2 runs them in separate sandboxes on the same bytes and all must accept. nanoda can never reject (a panic is `decline` or `fault`), so the effective rejecters are the Lean kernel and eink0rn.
- **Fan-out:** `deps` items come from `plan`, which is untrusted, but are bounded by `forEach.max` 100 (schema max 256), `MAX_STEPS` 512, `needs` must point backwards, `source` must be below the number of fetched repositories, and the JSON is size-limited. An item picks no image, command or resources. A lying `plan` only wastes its own work or breaks its own build (BL-4 for the cost).
- **Archive keys** include image, command, the item key and the content digest of every input (a source's tree digest, another archive's key), so one account's code can't poison another account's archive (`test_hostile_code_below_gets_an_archive_of_its_own`). `value` and `wants` are not in the key; they only choose which modules are compiled from the same source.
- **A challenge can't hide `sorry`, axioms or `native_decide`** that the statement depends on: such a challenge is declined (`challenge_invalid`) or the submission fails. A challenge that is already proven, or trivially true, passes by design (`test_a_challenge_may_be_proven_already`), and the check doesn't judge whether a theorem is true or provable.
- **Message length:** `px.verdict` cuts messages at 15,000 characters while the Worker allows 20,000 UTF-16 units; `check.py` keeps messages to about 3,000 characters, so the astral-character case can't reach the limit today.

## Previous findings (pen-test code review 2026-11-22: `verifier.md`, `FIX-LIST.md`)

| ID | Status for `verifiers/lean-v2` |
|---|---|
| V1 CI for the verifier | **Fixed in a different form:** `lean-verifier.yml` builds the images and runs the tests (but see BL-7). |
| V2 schema-checked contract | **Partly:** `contract/` plus `contract/examples` are tested on both sides. v2's own tests don't validate `verdict.json` against `verdict.schema.json` (the executor's `CheckVerdict::parse` does). |
| V3, V5, V7, V8, V9, V12, V13 (shell test and script hygiene) | **Moot:** the shell scripts are replaced by Python steps (`px.py`) and one test file. |
| V4, V6 (vendoring leanvfy) | **Changed:** v2 reuses `verifiers/lean/toolchain.lock` and `provision-toolchain.sh` and clones comparator at a pinned commit with two local patches (`patches/`). Upstreaming is still open. |
| V10 fake verifier | Unrelated to v2; unchanged. |
| V11 one Mathlib clone | **Moot:** no Mathlib in the image. |
| D4 landrun on Go 1.24.13 | **Moot for the image:** landrun is downloaded by `provision-toolchain.sh` but not copied into `check`; the lock still names go1.24.13. |
| D5 nanoda `rand` | **Still present:** the same nanoda build (`4c544ed4`) is shipped. The advisory's trigger doesn't apply. |
| D6 Ubuntu digest | **Carried over:** the same digest is pinned in `lean-v2/Dockerfile`; nothing runs `apt-get upgrade`. |
| Snapshot contract (F1, bytes tied to the job) | **Addressed in design:** the platform fetches repositories itself and locks them by tree digest. I did not test the platform side. |

## Contract

- **Schemas vs code:** regenerated with zod 4.6.7 from `platform/src/lib/contract`, byte-identical to `contract/*.schema.json`. `contract/examples/lease.json` and `report.json` validate, and `make_manifest.py` output validates against `manifest.schema.json`. All Lean reason codes are lowercase names of at most 32 characters.
- **Rust vs TypeScript, by reading `executor/src/contract.rs`:** field names, `camelCase`, `deny_unknown_fields`, the name and instance patterns (`a-0` to `a-999`), the leased step's `check`, `untrusted`, `rejectOnFailure`, `item` and `archive` fields, the verdict message limit (UTF-16 units) and the fetch-report fields all match.
- **Drift found:**
  - BL-1: JSON output limit 256,000 (node) vs 1,000,000 (contract).
  - The executor doesn't check what the Worker's schema limits (steps at most 32, inputs at most 1,024, `keep` at most 512, `item.wants` against the path pattern). It relies on the Worker; the code says so. Not a bug, but a Worker bug could pass odd paths to `trees::has`, and a pattern check there is cheap.
  - `contract/examples` holds one lease and one report. None covers `forEach`, `archive`, a fetch lease or a fetch report, so drift there isn't caught by the shared-example test.

## Checked, nothing found

- Workflows: no `pull_request_target` or `workflow_run`, no event data in `run:`, `contents: read` by default, `deploy-dev` not on push.
- Secrets in the repository: none in my scope.
- `infra/postgres` exposure: loopback plus tunnels; no weak auth.
- `infra/aws` IAM: no `PassRole`, no wildcard actions, terminate scoped by tag.
