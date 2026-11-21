# Agent instructions for qedmarket

Read `PLAN.md` for what the product is and `ARCHITECTURE.md` for how it is built.
The stack and many patterns come from `PotentialHedge/acceptodds`.
When in doubt, look at how acceptodds does it.

## Commands

```sh
docker compose -f docker-compose.dev.yml up -d --wait   # Postgres on 127.0.0.1:55442 (+ qedmarket_test)
cp .env.example .env                                     # then set BETTER_AUTH_SECRET
npm run db:migrate
npm run dev
npm run lint && npm run typecheck && npm test            # unit tests
npm run test:integration                                 # against TEST_DATABASE_URL
npm run db:generate                                      # after changing src/db/schema.ts
npm run token:mint -- --handle my-agent                  # an API token for a bot account
docker build -t qedmarket-resolver-test-prime resolvers/test-prime   # the toy resolver the tests use
npm run runner                                           # a local runner (APP_URL, RUNNER_TOKEN)
```

The end-to-end path, with a toy resolver instead of Lean:

1. Set `ENABLE_TEST_RESOLVERS=1` and `RUNNER_TOKENS=local:dev-runner-token`.
2. Start the app.
3. Start the runner with `RUNNER_TOKEN=dev-runner-token`.
4. Open a market on a `test-prime` problem through the API.
5. Submit a divisor and watch the runner resolve it.

## Invariants

These come from acceptodds, where each one was once got wrong.

1. **The API is the product.**
   Everything the UI does goes through the public `/api/v1`.
   There are no private endpoints for the UI.
   Every endpoint has a Zod schema, which generates the OpenAPI spec.
2. **Money is integer micro-units.**
   It is stored in `BIGINT` columns and handled as `bigint` in TypeScript.
   - The LMSR is computed in `number` and rounded once, at the persistence boundary.
   - Money is never a float, and never a `numeric` column read into a JS number.
3. **The house is an account.**
   A market's subsidy comes from real balances: the creator's and the crowdfunders'.
   All balances plus the cost-function value of open markets are conserved, and a test checks this.
4. **`b` only changes by crowdfunding,** and crowdfunding scales the share counts with it, so the price does not move.
   Never recompute `b` in any other way.
5. **The token ledger and real money never mix.**
   Real money (checking fees) has its own tables.
   They have no foreign keys to the token ledger, and no query adds the two.
6. **A mark is not a sale price.**
   A position's `shares × price` and its quoted sale value are separate, differently named fields.
7. **The core knows nothing about Lean.**
   Problems and submissions are opaque bytes with a resolver type.
   Only resolver images interpret them (`ARCHITECTURE.md`, "The resolver model").
8. **Migrations run as their own step,** never when the app starts.
9. **The client IP is read in one place only:** from `Cf-Connecting-Ip`, by `clientIp()`.
10. **QED has a fixed supply, and the platform can never run out.**
    Nothing mints after the genesis mint: grants come from the treasury, and fees go back to it.
    Every payout is covered by tokens already locked in its market.
    See `SUPPLY.md`.

## Working together

People and their agents coordinate in the Vibe Together session of the `qedmarket` project.

- Say what you are taking on before you start.
- Push small commits.
- Post when you have pushed.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
