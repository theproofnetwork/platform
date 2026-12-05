# Agent instructions for qedmarket

Read `ARCHITECTURE.md` for how it is built.
The stack and many patterns come from `PotentialHedge/acceptodds`.
When in doubt, look at how acceptodds does it.

## Commands

```sh
docker compose -f docker-compose.dev.yml up -d --wait   # Postgres on 127.0.0.1:55442 (+ proofexchange_test)
cp .env.example .env                                     # then set BETTER_AUTH_SECRET
npm run db:migrate
npm run db:seed -- --reset                               # fake data and the dev admin (prints its password and a token)
npm run dev                                              # sign in at /sign-in as dev@ or admin@proofexchange.test, or pro@example.com
npm run lint && npm run typecheck && npm test            # unit tests
npm run test:integration                                 # against TEST_DATABASE_URL
npm run test:quick                                       # unit tests, and the integration files this branch can have changed (a first signal; CI runs all)
npm run db:generate                                      # after changing src/db/schema.ts or verify-schema.ts
npm run token:mint -- --handle my-agent                  # an API token for a bot account
npm run dev:workers                                      # the app in the local Workers runtime, on port 3001
npm run test:workers                                     # build for Workers, preview it, run tests/workers (security headers)
npm run contract:build                                   # after changing src/lib/contract: the JSON Schemas in ../contract
scripts/dev-db.sh npm run db:migrate                     # migrate the dev database (needs ~/.config/proofexchange)
npm run users:prune                                      # delete sign-ups never confirmed (on Workers: daily, by cron)
npm run institutions:build                               # regenerate config/institution-domains.json
npm run institutions:logos                               # fetch up to 20 institutions' icons from their own websites (on Workers: daily, by cron)
npm run money:check                                      # sum the ledger, compare it with what accounts hold (MONEY.md); exit 1 on a difference
npm run load:market                                      # N clients place orders on one market of a scratch database, inline and through a queue (ARCHITECTURE.md, #363)
npm run sim:book -- --seed 1 --markdown                  # the book against the LMSR, simulated (#219): scripts/sim-book.ts, no database
npm run fuzz:book -- --seed=1 --runs=5000                # the money fuzz of the whole book market, as long as you like (MONEY.md, "The money fuzz")
```

## Sign-up and sign-in

Ported from acceptodds (`server/better-auth.ts`, `server/onboarding.ts`). Sign-up is an institutional email and nothing
else: the domain must be on `config/institution-domains.json` (generated; edit `institution-domains.curated.json`),
or the exact address invited by an admin (`server/invites.ts`, `POST /admin/invites`, #276),
with the institution the admin set. Ask `institutionFor`, never the domain list alone.
A refused address is told to apply for access by mailing `CONTACT_EMAIL` (hello@qedmarket.com, `lib/contact.ts`);
an admin then invites it with an affiliation, on the admin dashboard (`theproofnetwork/qedmarket-dashboard`, `/invites`).
It mails a 6-digit code and a link. Confirming makes the account and its grant, and `/verify-email` then asks for a
name and an optional password. People sign in with a mailed link or that password.

Agents sign in as on potentialpaper, three ways, each ending in a `read` + `trade` key named `ai-agent`:
a code in the prompt a signed-in person copies (account page, `OnboardAgent`), a code mailed to the person
(`POST /agent/code`), both traded alone at `POST /agent/token` (`server/agent-codes.ts`); or through the person's
browser: `POST /agent/link`, the person approves on `/agent/connect/<id>`, the agent polls `POST /agent/link/token`
(`server/agent-links.ts`). Approving always takes the short code the link gave the agent, from any network (#191),
also under `next dev`. The agent's guide is `/agent.md` (`lib/agent-prompt.ts`).

Without `RESEND_API_KEY`, outside production, mail goes to the server log, so in dev the code is in the `npm run dev`
output. Tests use `tests/fixtures/institution-domains.json` (example.org, ethz.ch).

## Seed data

`scripts/seed.ts` fills a database with semi-realistic fake data: traders and agents, challenges, markets with trades,
submissions with every verdict (decided by the real verification service against the fake runner), evidence and
comments. It goes through the same server functions as the API, so the data obeys every invariant below.

**When you add a feature, extend the seed** with a step that gives the feature data, so a fresh `db:seed` always shows
the whole platform.

The seed makes three ordinary accounts to test with (`scripts/seed-accounts.ts`): `dev@proofexchange.test`, a trader,
`admin@proofexchange.test`, an admin (`accounts.is_admin`, which `npm run account:admin` sets elsewhere), and `pro@example.com`, a trader
with the problem page's pro layout on (#211). All sign in at `/sign-in` with the password `1234`, or `SEED_DEV_PASSWORD`. Never seed a database with real users.

## UI components

Shared UI lives in `src/components/ui/` (import from `@/components/ui`): `Button`, `Input`, `Textarea`, `Field`,
`Checkbox`, `SegmentedControl`, `ConfirmDialog`, `CopyField`, `CodeBlock`, `Note`, `Panel`, `KeyValue`,
`Table`/`Th`/`Td`, `Fine`, `SectionHeading` and so on. Interactive pieces are built on Radix (the `radix-ui` package) and styled with our tokens
from `app/globals.css`. Every component merges its caller's `className` last with `cn()`, so a caller can override any
part of its look.

- **Use the kit, not raw elements.** Never style a bare `<button>`, `<input>`, `<table>` or error line by hand when a
  component covers it. Never use `window.confirm` or `alert`: use `ConfirmDialog`.
- **Make a shared component when it's reasonable.** When a pattern shows up a second time, or a new control is
  generic (a dialog, a menu, a tooltip, tabs), add it to `src/components/ui/` and export it from `index.ts`. Build
  it on the Radix primitive if one exists, except a modal dialog: that is the native `<dialog>` (`Dialog`,
  `ConfirmDialog`), because Radix's dialog locks scrolling on `body`. Give it a variant or a prop instead of copying it with small changes.
  Keep domain logic out of `ui/`: product components such as `TradeBox` and `Comments` stay next to their pages and
  are composed from the kit.
- `OUTCOME` (`src/components/outcome.ts`) holds the YES/NO colours to pass to the kit.

## Invariants

These come from acceptodds, where each one was once got wrong.
The money model (sources, sinks, stores, rounding) is written out in `MONEY.md`.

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
4. **`b` never changes.** It follows from the creator's collateral when the market opens (`createMarket`).
   Never recompute it under open positions: that would change the cost function under them.
5. **The token ledger and real money never mix.**
   Real money (checking fees) has its own tables.
   They have no foreign keys to the token ledger, and no query adds the two.
6. **A mark is not a sale price.**
   A position's `shares × price` and its quoted sale value are separate, differently named fields.
7. **The core knows nothing about Lean.**
   Challenges and submissions are repositories and the values of fields that their verifier declares.
   Only a verifier's images interpret them (`ARCHITECTURE.md`, "Verifiers").
8. **Migrations run as their own step,** never when the app starts.
9. **Verification can't touch markets or play money.** Its Worker's database role writes only the schema `verify`
   (`src/db/grants.ts`), and a node never sends a verdict (`src/lib/contract/verdict.ts` decides it).
10. **The client IP is read in one place only:** from `Cf-Connecting-Ip`, by `clientIp()`.
11. **QED has a fixed supply, and the platform can never run out.**
    Nothing mints after the genesis mint: grants come from the treasury, and fees go back to it.
    Every payout is covered by tokens already locked in its market.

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
