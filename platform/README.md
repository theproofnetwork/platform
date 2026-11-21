# platform

The proofexchange platform code. Specs: [`../specs/`](../specs/); architecture and decisions: [`../ai-notes/architecture.md`](../ai-notes/architecture.md).

Phase 1 (see [`../specs/roadmap.md`](../specs/roadmap.md)) is the runner, [F-003](../specs/features/F-003-runner.md), and the Lean verifier, [F-004](../specs/features/F-004-lean-verifier.md).

## Run

```sh
cd platform
npm install
npm test            # vitest; tests are named after acceptance criteria, e.g. F-003-AC6
npm run typecheck
```

Node 24 or newer. The code runs as TypeScript directly (`erasableSyntaxOnly`): no enums, namespaces or constructor parameter properties.

## Layout

```
src/runner/
  contract.ts         locators, job, verdict.json, the fixed machine (F-003 "Verifier contract")
  machines.ts         MachineProvider interface: one adapter per cloud
  run-once.ts         one run on one fresh machine: prepare, then check
  service.ts          queue, budget, retries, double run, tamper check, evidence
  store.ts            submission store (in memory; Postgres later)
  locators.ts         tamper check: content hash per locator
  budget.ts           monthly budget, worst case reserved before each run
  evidence.ts         evidence store (in memory, files; S3/R2 later)
  alarms.ts           alarms to operators
  docker-commands.ts  the exact docker run commands, shared with the published re-run script
  adapters/fake.ts    scripted provider for tests
test/runner/          tests per acceptance criterion
```

## Working in this repo

Several people and their coding agents work here at the same time. Pull before you start, commit small steps by explicit path, and push often.
