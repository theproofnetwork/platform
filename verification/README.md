# verification

Platform-side verification, [F-005](../docs/altered-spec/features/F-005-verification.md) (proposed): it decides when and how often a submission is run, pays for it, and turns results into market outcomes. That covers the queue, the monthly budget, reusing verdicts, retries, the two-run rule for a pass, evidence, and recovery after a crash.

The runner itself, which runs a verifier in a throwaway machine, is the Rust service in [`../runner/`](../runner/) ([F-003](../docs/altered-spec/features/F-003-runner.md)). Until its API exists, this package still contains the TypeScript run core (`contract.ts`, `run-once.ts`, `machines.ts`, `docker-commands.ts`, `adapters/`). That core is deleted once the service calls the runner's API instead.

Architecture and decisions: [`../docs/ai-notes/architecture.md`](../docs/ai-notes/architecture.md).

## Run

```sh
cd verification
npm install
npm test            # vitest; tests are named after acceptance criteria
npm run typecheck
```

Node 24 or newer. The code runs as TypeScript directly (`erasableSyntaxOnly`): no enums, namespaces or constructor parameter properties. The Docker tests use the test verifier in [`../verifiers/fake/`](../verifiers/fake/) and skip themselves without Docker. The Postgres tests use PGlite (Postgres in WebAssembly) unless `DATABASE_URL` is set.

## Layout

```
src/
  service.ts          queue, budget, retries, double run, reuse, evidence, recovery
  budget.ts           Budget interface, in-memory monthly budget
  budget-postgres.ts  monthly budget in Postgres
  store.ts            submission store interface, in-memory version
  store-postgres.ts   submission store in Postgres
  db/                 Drizzle schema and migrations helper (migrations in drizzle/)
  evidence.ts         evidence store (in memory, files; S3/R2 later)
  alarms.ts           alarms to operators
  locators.ts         tamper check (moves into the run: the verifier reports /out/sources.json)
  contract.ts, run-once.ts, machines.ts, docker-commands.ts, adapters/
                      TypeScript run core, replaced by the Rust runner
test/                 tests per acceptance criterion
```

## Working in this repo

Several people and their coding agents work here at the same time. Pull before you start, commit small steps by explicit path, and push often.
