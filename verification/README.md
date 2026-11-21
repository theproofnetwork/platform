# verification

Platform-side verification, [F-005](../docs/specs/features/F-005-verification.md). It decides when and how often a submission is run, pays for it, and keeps the evidence:
- the queue
- the monthly budget
- reusing verdicts
- retries
- the two-run rule for a pass
- recovery after a crash

The runner, which runs a verifier in a throwaway machine, is the Rust service in [`../runner/`](../runner/) ([F-003](../docs/specs/features/F-003-runner.md)). This package talks to it only through its HTTP API, and validates submissions against the runner's published job schema (`../runner/schemas/job.schema.json`).

Planned: this package moves into the platform app (`../platform/`), which uses the same stack (TypeScript, Drizzle, Postgres).

Architecture and decisions: [`../docs/ai-notes/architecture.md`](../docs/ai-notes/architecture.md).

## Run

```sh
cd verification
npm install
npm test            # vitest; tests are named after acceptance criteria (F-005-ACn)
npm run typecheck
```

- Node 24 or newer.
- The code runs as TypeScript directly (`erasableSyntaxOnly`): no enums, namespaces or constructor parameter properties.
- The Postgres tests use PGlite (Postgres in WebAssembly), so no server is needed.
- The tests use a fake runner (`test/f005-helpers.ts`). `test/runner-api-contract.test.ts` checks that it answers exactly like the runner's published schemas.

## Layout

```
src/
  service.ts          F-005: submit, dispatch (send in order within budget), poll (act on ended runs), recover
  worker.ts           the loop: recover once at start, then tick at an interval
  runner-client.ts    the runner API: RunnerClient interface, HttpRunnerClient, response types (Zod)
  job.ts              the job, validated against the runner's job schema (ajv)
  budget.ts           Budget interface, in-memory monthly budget
  budget-postgres.ts  monthly budget in Postgres
  store.ts            submission store interface, in-memory version
  store-postgres.ts   submission store in Postgres
  db/                 Drizzle schema and migrations helper (migrations in drizzle/)
  evidence.ts         evidence store (in memory, files; S3/R2 later)
  alarms.ts           alarms to operators
```

To regenerate migrations after a schema change: `npm run db:generate`.
