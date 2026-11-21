# runner

The proofexchange runner, [F-003](../specs/features/F-003-runner.md): it runs a market's verifier on a submission in an isolated machine that is thrown away afterwards, and returns a verdict with evidence. It knows nothing about markets or trading. The platform (the web app, built later in `../platform/`) calls the runner; the runner never calls the platform's internals.

Verifiers are container images that follow the verifier contract in F-003. The first one is the Lean verifier, [F-004](../specs/features/F-004-lean-verifier.md), in its own repository.

Architecture and decisions: [`../ai-notes/architecture.md`](../ai-notes/architecture.md).

## Run

```sh
cd runner
npm install
npm test            # vitest; tests are named after acceptance criteria, e.g. F-003-AC6
npm run typecheck
```

Node 24 or newer. The code runs as TypeScript directly (`erasableSyntaxOnly`): no enums, namespaces or constructor parameter properties.

## Layout

```
src/
  contract.ts         locators, job, verdict.json, the fixed machine (F-003 "Verifier contract")
  machines.ts         MachineProvider interface: one adapter per cloud
  run-once.ts         one run on one fresh machine: prepare, then check
  service.ts          queue, budget, retries, double run, tamper check, evidence
  store.ts            submission store interface, in-memory version
  db/                 Postgres schema (Drizzle)
  locators.ts         tamper check: content hash per locator
  budget.ts           monthly budget, worst case reserved before each run
  evidence.ts         evidence store (in memory, files; S3/R2 later)
  alarms.ts           alarms to operators
  docker-commands.ts  the exact docker run commands, shared with the published re-run script
  adapters/           machine providers: fake (tests); docker (local) and aws next
test/                 tests per acceptance criterion
```

## Working in this repo

Several people and their coding agents work here at the same time. Pull before you start, commit small steps by explicit path, and push often.
