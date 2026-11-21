# Progress

Maintained by the AI.

## Done

## In progress
- **F-003 Runner** on the branch `f-003-runner`, code in `platform/`. Two agent sessions work on it in parallel, split by file:
  - **Session A:** `src/runner/service.ts`, `store.ts`, `locators.ts`.
  - **Session B:** `src/runner/adapters/*` and `test/`.
  - **Shared (committed):** `contract.ts`, `machines.ts`, `run-once.ts`, `docker-commands.ts`, `budget.ts`, `evidence.ts`, `alarms.ts`. Change these only after telling the other session.
  - **Done:**
    - the contract (Zod)
    - the provider interface
    - a single run with the runner's rules
    - budget, evidence and alarms
    - the service: queue, retries, double run, reuse, tamper check, sweeper, guard against providers without VM isolation
  - **Still open:**
    - AC tests (session B)
    - the Docker adapter (session B, development only)
    - a Postgres store instead of the in-memory one
    - the AWS adapter (needs an AWS account)
    - the real content hasher (must run sandboxed)
    - AC1–AC3, which need the Lean verifier image (F-004)

## Next
