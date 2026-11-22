# F-005: Verification

## Purpose
Turns submitted proofs into market outcomes. The platform decides when and how often to run a submission, pays for it, and keeps the evidence; the runner only runs ([F-003](F-003-runner.md)). This keeps the runner minimal and puts every decision about money and markets in the platform.

## How it works
- **Submitting:** a logged-in person, or their agent, submits a proof for a market through the platform's API: a repository, a commit and a module. The challenge and the verifier come from the market. The job is validated against the runner's published job schema before it is queued.
- **Snapshots:** when a market is created, the platform copies the challenge's repository at its commit; when a proof is submitted, the submission's. It does so without running anything from them, and stores each as a git bundle in its snapshot store, named by the bundle's hash and never changed or deleted. The job refers to these snapshots, so retries, the second run and later re-runs work even if a repository is deleted.
- **Queue:** submissions are sent to the runner in order of submission.
- **Reuse:** the same locators give the same verdict. A stored `passed` or `rejected` verdict is reused instead of running again. `couldnt_finish` isn't reused, so the same submission can be tried again.
- **Budget:** a monthly budget caps what runs cost. Before a run, the most it could cost (the runner's `maxCostCents`) is reserved; afterwards the real cost the runner reports is charged. When the budget is used up, submissions wait in the queue instead of failing.
- **Retries:** after `infrastructure_error`, the run is retried automatically, up to 3 times. Failures on our side are never reported as the prover's verdict. After the third retry, the submission stalls and the operators are alarmed.
- **A pass needs two runs that agree,** on two different machines. If they disagree, the result is `couldnt_finish` with the reason `runs_disagree`, and an alarm goes to the operators. `rejected` and `couldnt_finish` are final after one run.
- **Evidence:** every verdict is published at a permanent URL, with the runner's results for each run (logs, hashes, versions, re-run command), and the challenge's and the submission's snapshots.
- **Outcome:** a passing submission made before the market's due date resolves the market ([platform.md](../platform.md#core-concepts)).
- **Recovery:** after a crash of the platform, submissions that were being run are sent again with the same idempotency key (one per submission and run attempt). A run that is still going is picked up instead of started and paid for twice. A recovery doesn't count as a failure on our side.

## Acceptance criteria
- **F-005-AC1:** Submissions are sent to the runner in order of submission.
- **F-005-AC2:** Submitting the same locators again returns a stored `passed` or `rejected` verdict without a new run. After `couldnt_finish`, it starts a new run.
- **F-005-AC3:** When the monthly budget is used up, submissions wait in the queue and are sent once budget is available again. The month's spending never exceeds the budget, also across restarts.
- **F-005-AC4:** An `infrastructure_error` is retried automatically, and no verdict is reported until a run finishes. After the third retry, the submission stalls and an alarm is raised.
- **F-005-AC5:** A pass is only reported after two runs on different machines both pass. When the second run disagrees, the result is `couldnt_finish` with the reason `runs_disagree`, and an alarm is raised.
- **F-005-AC6:** Every verdict is published at a permanent URL with the runner's results of every run.
- **F-005-AC7:** After a restart, submissions that were being run are sent again with the same idempotency key and keep their place in the queue. A run still in progress is picked up instead of started twice.
- **F-005-AC8:** A submission whose job doesn't match the runner's job schema is refused before it is queued.
- **F-005-AC9:** A submission whose repository, or whose challenge's repository, is deleted afterwards is still run, retried and re-runnable from the snapshots.

## Out of scope
- Running verifiers and isolating them ([F-003](F-003-runner.md)).
- Creating markets and trading.
