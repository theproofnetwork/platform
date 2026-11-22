# F-003: Runner

## Purpose
The runner has one task: run a verifier on a submission in an isolated machine that is thrown away afterwards, and report what happened. It knows nothing about markets, budgets, queues of submissions or retries; the platform decides when to run what ([F-005](F-005-verification.md)). It is a separate service with its own API, so it can be built, deployed and secured on its own ([platform.md](../platform.md#core-concepts)).

## How it works

### API
- Only the platform may call it; every request carries the platform's key.
- **`POST /v1/runs`** with a job: the challenge locator (snapshot, module and theorem name), the submission locator (snapshot and module) and the verifier locator. Answers with the run's id.
  - Requests carry an idempotency key. The same key returns the same run instead of starting a second one.
- **`GET /v1/runs/{id}`** answers with the run's status and, once finished, its result:
  - `waiting`: accepted, waiting for a free machine
  - `running`
  - `finished`: the result is there
  - `infrastructure_error`: a failure on our side (a machine didn't start, a connection dropped). This is never a verdict; the platform decides whether to try again.
- **`GET /v1/limits`** answers with the fixed machine, the time limit and the most one run can cost (`maxCostCents`), so the platform can reserve budget before a run.
- The job, the result and `verdict.json` are described by published JSON Schemas, the API by an OpenAPI description. Requests that don't match are refused with a stable error code.

### Running
- Every run gets a fresh machine with 4 vCPU, 16 GB RAM and 150 GB disk, and a 6-hour time limit. The machine is destroyed afterwards. Machines left over after a crash are found and destroyed.
- At most a configured number of runs happen at once. Further runs wait, in the order they arrived.
- **Inputs:** the runner reads the challenge's and the submission's snapshots from the platform's snapshot store, checks each against the hash of its bundle in the job, and puts them and the job into the machine's `/in`. Nothing is fetched from anywhere else, so a run never depends on anyone's repository still existing.
- The verifier runs in two steps, both without any network:
  - `prepare` unpacks the inputs and builds what `check` needs.
  - `check` judges.
- **Tamper check:** after `prepare`, the content hashes the verifier reports must match the hashes in the job. If it doesn't, `check` doesn't run, and the result is `couldnt_finish` with the reason `tampered`. The verifier image itself is pinned by its digest.

### Result
- **Verdict:** `passed`, `rejected` or `couldnt_finish`, with a reason and a message.
- **The runner's own rules:**
  - A missing or invalid `verdict.json`, or a crash, gives `couldnt_finish` with the reason `verifier_error`, never `rejected`.
  - Exceeding the time or memory limit gives `couldnt_finish` with the reason `timeout` or `out_of_memory`.
- **Evidence:** every checker's log, the hashes of what was checked, the tool versions, the machine's id, the duration, and the command that repeats the check locally (`docker run <image>@<digest> …`).
- **Cost:** what the run actually cost (`costCents`), from the machine's price and the duration. Also reported for `infrastructure_error`, as far as a machine ran.

## Verifier contract
Every verifier is a container image that follows this contract. The runner relies on nothing else, so any verifier that follows it can be plugged in ([F-004](F-004-lean-verifier.md) is the first).
- **`prepare`:**
  - Reads `/in/job.json` (the challenge and submission locators), `/in/challenge.bundle` and `/in/submission.bundle`.
  - Prepares everything `check` needs in `/work`.
  - Writes `/out/sources.json`: the sha256 of the challenge's and the submission's content (`{"challenge": "…", "submission": "…"}`), computed like the locators' hashes.
  - Runs without network.
- **`check`:**
  - Runs without network, reading only `/work`.
  - Writes `/out/verdict.json` and its logs to `/out/logs/`.
  - Exits with 0 whenever it wrote a verdict, including "rejected".
- **`/out/verdict.json`:**
  - `verdict`: `passed`, `rejected` or `couldnt_finish`
  - `reason`: a stable code from the verifier's published list
  - `message`: a readable explanation
  - `hashes`: the hashes of what was checked
  - `versions`: the tool versions that judged it
- Each step gets its own, empty `/out`. The runner takes `sources.json` only from `prepare` and `verdict.json` only from `check`, and reads only regular files, with size limits.
- Time and memory limits are enforced by the runner, not by the verifier.

## Acceptance criteria
- **F-003-AC1:** A known-correct proof passes. Each of these known-wrong proofs is rejected with its reason:
  - one that uses `sorry`
  - one that uses an axiom outside the allowed list
  - one that changes the statement
  - one that redefines a definition of the challenge
- **F-003-AC2:** Every case in the attack test suite is rejected. The suite lives in the repository, and every newly found attack is added to it before it's fixed.
- **F-003-AC3:** A submission whose build tries to reach the network, the platform or other runs fails to do so. This is tested with a hostile test submission.
- **F-003-AC4:** A run that exceeds the time or memory limit ends as `couldnt_finish` with the reason `timeout` or `out_of_memory`.
- **F-003-AC5:** A simulated machine failure gives the status `infrastructure_error` and no verdict.
- **F-003-AC6:** Running the result's re-run command gives the same verdict.
- **F-003-AC7:** When the content `prepare` reports doesn't match the job's hashes, `check` doesn't run, and the result is `couldnt_finish` with the reason `tampered`.
- **F-003-AC8:** After a run, its machine no longer exists. A machine left over from a crash is destroyed.
- **F-003-AC9:** A test verifier that crashes, or writes no or invalid `verdict.json`, gives `couldnt_finish` with the reason `verifier_error`.
- **F-003-AC10:** Two requests with the same idempotency key start one run.
- **F-003-AC11:** A request without the platform's key, or one that doesn't match the published schema, is refused with a stable error code, and nothing runs.
- **F-003-AC12:** With the limit at N runs at once, run N+1 waits until one finishes, and waiting runs start in the order they arrived.
- **F-003-AC13:** The published JSON Schemas and the OpenAPI description match what the API accepts and returns.
- **F-003-AC14:** A finished run reports its cost, and it's never more than the `maxCostCents` that `GET /v1/limits` announces.

## Out of scope
- Deciding when and how often to run: queue of submissions, budget, reusing verdicts, the two-run rule, retries, publishing evidence ([F-005](F-005-verification.md)).
- Choosing a machine size (tiers). For now every run gets the same machine.
- Accepting a verification the prover ran themselves on GitHub.
