# F-003: Runner (proof verification)

## Purpose
The runner decides whether a submission proves a market's theorem. It runs the market's fixed verifier on the submission in an isolated machine that is thrown away afterwards, and returns a verdict with evidence anyone can check again. It knows nothing about trading. The verification service settles markets through the API, like any other client ([platform.md](../platform.md#core-concepts)).

## How it works
- **Input:**
  - the challenge locator
  - the submission locator
  - the verifier locator ([platform.md](../platform.md#core-concepts)): the runner runs its container image, pinned by its digest
- **Before running:** the content behind each locator is checked against its stored hash. A mismatch is reported as tampered, and nothing runs.
- **Running:**
  - Every run gets a fresh machine with 4 vCPU, 16 GB RAM and 150 GB disk, and a 6-hour time limit. The machine is destroyed afterwards.
  - The verifier runs in two steps:
    - `prepare` fetches sources and dependencies, with network access to git hosts only.
    - `check` runs without any network.
- **Tiers:** later we will extend to more ressource intense tiers. For now we only consider some small job like 4vCPU, 16GB RAM and 6h
- **Verdict:**
  - **passed**
  - **rejected**, with a reason: statement mismatch, disallowed axiom, kernel rejection, …
  - **couldn't finish**, with a reason: timeout, out of memory, unsupported feature
- **Failures on our side** (a machine doesn't start, the connection drops) are retried automatically, up to 3 times. They are never reported as the prover's verdict.
- **A pass needs two runs that agree,** on two different machines. If they disagree, the result is "couldn't finish", and an alarm goes to the operators. 
- **The same locators give the same verdict.** A "passed" or "rejected" verdict is reused instead of running again. "Couldn't finish" isn't reused, so the same submission can be tried again.
- **Evidence:** every verdict is published at a permanent URL, with:
  - the verdict and its reason
  - every checker's log
  - the hashes of what was checked
  - the command that repeats the check locally (`docker run <image>@<digest> …`)
- **Queue and budget:**
  - Runs start in order of submission.
  - A monthly budget caps what runs cost. When it's used up, runs wait in the queue instead of failing.

## Verifier contract
Every verifier is a container image that follows this contract. The runner relies on nothing else, so any verifier that follows it can be plugged in ([F-004](F-004-lean-verifier.md) is the first).
- **`prepare`:**
  - Reads `/in/job.json`, which holds the challenge and submission locators.
  - Fetches everything it needs into `/work`.
  - Network access is limited to git hosts.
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
- **The runner's own rules:**
  - A missing or invalid `verdict.json`, or a crash, counts as `couldnt_finish` with the reason `verifier_error`, never as `rejected`.
  - Time and memory limits are enforced by the runner, not by the verifier.

## Acceptance criteria
- **F-003-AC1:** A known-correct proof passes. Each of these known-wrong proofs is rejected with its reason:
  - one that uses `sorry`
  - one that uses an axiom outside the allowed list
  - one that changes the statement
  - one that redefines a definition of the challenge
- **F-003-AC2:** Every case in the attack test suite is rejected. The suite lives in the repository, and every newly found attack is added to it before it's fixed.
- **F-003-AC3:** A submission whose build tries to reach the network, the platform or other runs fails to do so. This is tested with a hostile test repository.
- **F-003-AC4:** A run that exceeds the time or memory limit ends as "couldn't finish" with the reason `timeout` or `out_of_memory`.
- **F-003-AC5:** A simulated machine failure is retried automatically, and no verdict is reported until a run completes.
- **F-003-AC6:** A pass is only reported after two runs on different machines both pass. When the second run is made to disagree, the result is "couldn't finish", and an alarm is raised.
- **F-003-AC7:** Running the published re-run command gives the same verdict.
- **F-003-AC8:** Submitting the same locators again returns a stored "passed" or "rejected" verdict without starting a run. After "couldn't finish", it starts a new run.
- **F-003-AC9:** A locator whose content no longer matches its hash is reported as tampered, and no run starts.
- **F-003-AC10:** When the monthly budget is used up, new runs wait in the queue and start once budget is available again.
- **F-003-AC11:** After a run, its machine no longer exists.
- **F-003-AC12:** A test verifier that crashes, or writes no or invalid `verdict.json`, gives `couldnt_finish` with the reason `verifier_error`.


