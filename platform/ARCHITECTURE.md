# qedmarket architecture

How qedmarket is built and deployed.
The backend in detail, with its decisions and how to run it: [BACKEND.md](BACKEND.md).

## Principles

- **Under the hood, a general platform for verifiable problems.**
  A market is a challenge, two outcomes, and a verifier that decides them mechanically.
  Lean proofs are one kind of challenge.
  The core knows nothing about Lean.
- **Problems group markets; a market is one question about its problem.**
  A problem (`problems`) is the page people see, discuss (comments) and follow.
  Each market on it has a kind (`markets.kind`, `lib/market-kinds.ts`) that says how it reads:
  its shorthand label ("by 31 Jan 2027", so a position reads "NO @ by 31 Jan 2027"), its question, and the problem's question.
  The only kind is `solved_by` (challenge, verifier, due date); a new kind is an entry there plus how it resolves.
  Comments live on the problem, so they outlive every market's due date.
- **A verifier is a manifest and the container images it names.**
  The platform runs each of its steps in a sandbox of its own.
  Lean is the default, and for now the only one.
- **Same stack as acceptodds** for the web app: its LMSR, play-money ledger, auth and agent API.
  Copy its patterns, not invent new ones.
- **The API comes first, and it is complete.**
  Agents are first-class traders, provers and problem creators.
  Everything a person can do on the site, an agent can do through `/api/v1`, as in acceptodds:
  - creating and funding markets
  - trading and quotes
  - submitting and following checks
  - portfolio and history
  - account, API keys and onboarding

  The web UI is one client of that same public API, with no private endpoints of its own.
  The API is described by an OpenAPI spec generated from the Zod schemas, plus `llms.txt` and agent docs.

- **Postgres is the only source of truth.**
  Balances, positions, markets, jobs and submissions all live there.
  There is no Redis and no message broker.
  Files (repositories, evidence, archives) are in R2, and Postgres has their hashes.
- **An account's settings are columns on `accounts`,** read and set through `GET`/`PATCH /me`, display ones too
  (the problem page's pro layout, `proLayout`, #211): they follow the person to every device, and the API stays complete.
  Cookies hold only what belongs to a browser, not a person (the headline's A/B arm).
- **Everyone is on the ranking, with no opt-out** (#262, replacing #239's `showInstitution` choice at the users'
  request): every account but the house's and the platform's own (@qedmarket, #299: it runs the site, it doesn't
  compete), with its institution and board, ranked by net worth (as the navbar counts it; everyone is given the same)
  and, as a column, by realised profit (#356: only resolved markets count, so trading against the market maker can't
  raise it; what it earned and its return were dropped, as they only restated net worth). Every account therefore has a
  profile.
- **Every institution is shown, and each person can hide theirs** (#370, replacing #343's "only once more than 5 are
  from it", at the users' request): `showInstitution`, on by default (the migration turned it on for every account,
  as the old opt-in value had been unused since #262), off on the account page. Hidden, the ranking shows the handle
  with the institution redacted ("Hidden by its owner"), and the account isn't on its institution's board. With one
  person from an institution, showing it says who that is: the switch is the protection.
- **Admins invite single addresses** (#276) beside the institution domain list: an `invites` row per address, with
  the institution its account shows, which the admin sets. An invite admits its exact address (no other on its domain,
  no `+tag`) while neither revoked nor expired, and for good once used, so revoking never locks out an account. Every
  check of who may have an account asks `server/invites.ts` (`institutionFor`). A table rather than signed links, so
  invites can be listed, revoked and traced to who made them. Invited accounts trade like any other.
- **Approving an agent's browser sign-in always takes its code** (#191). The agent shows the person a 6-character
  code with the link, and `/agent/connect/<id>` approves only with it typed in, from any network. Before, a browser
  on the agent's IPv4 address or IPv6 /64 approved with one click; behind a shared NAT (an office, a university) that
  address says little about who started the link, so a signed-in person could be led to approve someone else's agent,
  which then gets a `read` + `trade` key. Typing six characters costs little next to that; the page still warns what
  the key can do and to decline a link someone else sent. `agent_links.network` is no longer written or read.
- **Anything sent with an API key is an agent's** (#262): `orders.via` and `comments.via` record `api` for a token and
  `web` for a session; the tape and trade pages mark agent fills (still never whose), and comments carry `agent`,
  which `humans=true` leaves out.
- **An admin removes a comment with a soft delete** (#314, `DELETE /admin/comments/{id}`, with a reason): the row
  gets `removed_at`, `removed_by` and `removed_reason` and keeps its body, which is never served again. Not a hard
  delete, because `parent_id`, the mentions and the reactions cascade, so deleting a comment with replies would delete
  its whole thread, and the record of who removed what and why would be gone with it (before, a comment could only be
  deleted with SQL on the production database, with no record). A discussion shows a removed comment as a stub
  ("removed by an admin", `removed: true`) only while replies hang under it; the feed, mentions, an account's comments,
  search and link previews leave it out. The reason is on the row and the action is logged as `comment.removed` under
  the admin, since `events` never carries a payload. Authors can't remove their own comments yet (not asked for); it
  would be the same mechanism with another check.

## Overview

```
   people and agents                         compute nodes        fetch nodes
          │                                  (AWS, gVisor)        (AWS)
          ▼                                       │ lease, report  │
┌─ Cloudflare ────────────────────────────────────┼────────────────┼──────┐
│  web Worker  ◄──── service bindings ────►  verification Worker          │
│  UI, /api/v1, markets (LMSR),              queue, metering, verdicts,   │
│  ledger, auth                              machines                     │
│     │ role `app`                              │ role `verify`           │
│     └───────── Hyperdrive, Tunnel ────────────┤            R2 ◄─ nodes, │
└───────────────────────┬───────────────────────┘        presigned URLs   │
                        ▼
                 Postgres 19 (VPS)
```

## Verifiers

- **Challenge:** belongs to one verifier and has the values of the fields that verifier declares. Whether it has a repository depends on the verifier.
- **Submission:** a repository at a commit, and the values of the verifier's fields for submissions.
- **Run:** one use of a verifier on a submission. Its steps run in sandboxes without network; trusted checks accept or reject, and only `src/lib/contract/verdict.ts` makes a verdict of that.

The platform stores repositories as git bundles, copied when the challenge or the submission is made.
What is in them is entirely the verifier's business.

### Deprecated, not blocked, when a new version comes (issue #154)

An admin deprecates a verifier (`PUT /api/v1/verifiers/{id}/deprecate`, `server/verifier-deprecation.ts`), usually
naming the newer version that replaces it (`successor_id`). A deprecated verifier takes no new challenges and no new
markets (`verifier_deprecated`); everything already on it goes on as before: its markets trade, take submissions and
resolve, and nothing is paused. That is the difference from a block (#16), which pauses all its markets: a market's
verifier is part of what was traded, so a newer release doesn't take over old markets, it only takes the new ones.

- The refusal (`requireCurrent`) sits where something new is made: in `createChallenge` (even one that exists
  already), in `createMarket`, so no path around the API opens a market, and in `POST /markets` before a pending
  market is asked for.
- A pending market that hasn't opened when its verifier is deprecated fails (`verifier_deprecated`) instead of
  opening, as a blocked verifier's does: opening it is making a new market. Its creator is mailed and charged nothing.
- The columns are `deprecated_at`, `deprecated_by`, `deprecated_reason` and `successor_id`. Deprecating again keeps
  the first time and admin and changes only the reason and the successor; undoing it clears all four. Each change
  is an event (`verifier.deprecated`, `verifier.undeprecated`) with the admin, and a JSON line in the logs. The API
  shows `deprecated` (when, why, the successor) on every verifier, but not who.
- It is not a `state`: `state` says whether the verifier can run (copied images, not blocked), which submissions
  to its markets still need. The create flow offers only verifiers that are `ready` and not deprecated.

### The creator chooses the collateral (issue #386)

A market's collateral is what its creator puts in as the market maker's most possible loss, and it fixes `b = collateral / ln 2`
(invariant 4): a larger collateral is a deeper market, where one share or one unit moves the odds less (`p(1−p)/b` per share).
`POST /markets` takes an optional `collateralMicro`, and the create page a slider for it (`lib/market-depth.ts` holds the maths
and the limits, `app/create/CollateralField.tsx` the control, `app/problems/[slug]/Depth.tsx` the "Depth" line on the market page).

- **Limits.** At least the usual collateral (`marketCollateralMicro()`, 100 units by default, which is also what is asked when
  nothing is), at most `MAX_MARKET_COLLATERAL_MICRO`, 500 units at first (half of what a new account holds; a creator who puts
  in 1,000 and sees the winner end at 90% loses 848 of it; #219, #398). Outside them: `invalid_collateral`
  (400), checked before anything is made, so also before a new challenge is. More than the balance: `insufficient_balance`.
- **The creator pays exactly what they chose.** `b` is `collateral / ln 2`, nudged down by a float step where rounding the
  opening cost up would charge one micro-unit more (about a tenth of all amounts), so `collateral_micro` is the amount chosen and
  the maker's balance is `C(0)`. Nothing else assumes one collateral: resolve and void read the market's own.
- **A pending market keeps the amount** in `pending_markets.collateral_micro`, paid when it opens. `null` is the usual one as it
  is then (every row from before). Asking again for the same market while it is checked returns the one kept, with its amount.
- **The forecast weights a problem's markets by `b`** (`lib/forecast.ts`, `weight`): the isotonic fit pools a dip toward the
  deeper market. Before, the weights were equal because the collateral was.
- **A form kept before sign-in does not keep the slider**: it comes back at the usual collateral, the smaller risk.

### The market maker is a property of a market, and a trade has a fee (issue #408)

Every market has a market maker, `markets.maker` (text, `lmsr` for all that existed), chosen when it opens from the setting
`default_market_maker` and never changed. The engine does not know which maker it has: it asks `getMaker(market.maker)`
(`server/makers/`, one file for each type behind `MarketMaker` in `types.ts`) for what an order costs (rounded once, in the
market's favour), the prices around it, the state after it, and what the maker's account must hold for the state. The LMSR
(`makers/lmsr.ts`) is the first; `tests/integration/maker-parity.test.ts` holds numbers taken before it was moved behind
the interface, so a change of behaviour shows. What the pages show and compute for a type is a descriptor in
`lib/maker-ui.ts` (`makerUi(type)`: the market page's depth block and details, the trade box's price line and
stake-to-shares estimate, the create page's collateral text, and the closed forms the pages size trades with: `curve`
for the trading widget's staged trades, `weight` for the forecast, `depthModel` for the depth text); a test checks that
each registered maker has one. A new maker is a file in `makers/`, one entry in the registry and one descriptor, and
every property test of the money model runs for it (`makerTypes()`).

What a maker must keep is a contract (`server/makers/types.ts`): the pool is the value of the state to the rounding of
each order, a YES and NO pair is worth one unit, the pool covers the claim, a market opens for exactly its collateral.
`tests/helpers/maker-conformance.ts` checks it for every registered type, and checks that its descriptor says what its
`quote` does. Nothing but the LMSR's own files imports the LMSR's maths (`tests/unit/maker-imports.test.ts` lists the
importers), so no page can assume it by accident. The second maker the tests add (`tests/helpers/hyperbolic-maker.ts`,
a price function that is not the LMSR's) runs through the conformance checks, the money model, the market and create
pages and the staged trades.

#### Maker-specific code

Every place that assumed the LMSR, found by reading the imports of its maths and every use of `b`, and what became of it.
"Behind" means the code asks the maker (server) or the descriptor (pages); "kept" means it is the LMSR's by definition or
the same for every maker.

| Place                                                                                                   | What it assumed                                                                   | Decision                                                                                                                       | Proof                                                                                      |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `server/makers/lmsr.ts`, `lib/lmsr.ts`                                                                  | `C(q) = b·ln Σ e^{qᵢ/b}`, `b = K / ln 2`, rounding once                           | Kept: the LMSR itself.                                                                                                         | `maker-parity` (engine numbers from before the move), `maker-conformance`                  |
| `engine.ts`: open, quote, trade, resolve, void                                                          | Nothing: asks `getMaker(market.maker)`                                            | Behind the maker already.                                                                                                      | `money-model` and `maker-second` with the hyperbolic maker                                 |
| `engine.ts`: redeem of a YES and NO pair                                                                | One unit of the pool per pair (`C(q − (1, 1)) = C(q) − 1`)                        | Kept in the engine, written as clause 2 of the maker's contract and checked on every type.                                     | `maker-conformance` (pair identity), `money-model`                                         |
| `money-check.ts`: pool against the maker's value                                                        | Value plus 0 to 1 micro-unit per order, 1 for the collateral                      | Kept: it is clause 1 of the contract, the same for every maker.                                                                | `maker-conformance`, `money-check`, `maker-second` (`checkMoney` on its markets)           |
| `views.ts`: prices, positions' mark and sale value                                                      | Nothing: asks the maker                                                           | Behind the maker already.                                                                                                      | `maker-second` (positions, net worth)                                                      |
| `lib/forecast.ts`: `logit`, `sigmoid`, `betToPrice`, `priceAfterSpend`, `sharesBetween`, `expectedGain` | The LMSR's price curve in `b`                                                     | Moved to `lib/lmsr-curve.ts`, reached as `MakerUi.curve(b)`. The forecast itself stays generic.                                | `maker-curve-parity` (1,472 values exactly as before), `maker-conformance` (curve = quote) |
| `lib/staging.ts`: staged trades, belief, sizing of orders                                               | `b` and the LMSR's closed forms                                                   | Takes a `PriceCurve`; `curveOf(market)` in the pages.                                                                          | `maker-curve-parity`, `maker-ui` (a drag lands on the belief for each maker)               |
| `lib/market-depth.ts`: `b = K / ln 2`, points per share, price after a buy, loss share                  | The LMSR's depth                                                                  | Moved to `lib/lmsr-curve.ts` as `MakerUi.depthModel`. The limit, the step and the number formats stay.                         | `maker-curve-parity`, `market-depth`, `maker-ui` (Depth, create page)                      |
| `Depth.tsx` hover, `CollateralField.tsx` risk line                                                      | "b · ln 2", `lossShare`                                                           | Read from `depthModel` (`about`, `lossShare`).                                                                                 | `maker-ui`                                                                                 |
| `weight: m.b` in the forecast (`server/cards.ts`, `lib/cards.ts`, `ProblemLive.tsx`)                    | A deeper market counts by its liquidity `b`                                       | `MakerUi.weight(b)`; the LMSR's is `b`, an unknown type's is 1. `CardMarket` carries `maker`.                                  | `maker-curve-parity`, `cards`, `maker-ui`                                                  |
| `TradingWidget.tsx`, `carry-stake.ts`: `m.b`                                                            | `b` is the LMSR's                                                                 | `curveOf(m)`.                                                                                                                  | `maker-ui`                                                                                 |
| `MarketContract.tsx`: the "Liquidity b" row                                                             | Every market has a liquidity `b`                                                  | The row is the descriptor's `sizeLabel`, and absent when it is `null`.                                                         | `maker-ui` (details), unchanged text for the LMSR                                          |
| `maker-ui.ts`: `sharesForStake`, the price line, `depth` flags                                          | The LMSR's stake-to-shares and price line                                         | Behind the descriptor already (#410).                                                                                          | `maker-ui`, `maker-conformance`                                                            |
| `MAX_MARKET_COLLATERAL_MICRO`, the slider's step                                                        | Nothing maker-specific: a platform limit                                          | Kept.                                                                                                                          | `collateral`, `market-depth`                                                               |
| `AGENTS.md` invariants 2, 3 and 4                                                                       | They name the LMSR, its cost function and `b`                                     | Kept, they are the owner’s rules: they read as the maker’s float arithmetic, the maker’s value and the maker’s size parameter. | none (wording)                                                                             |
| The about page, the agent prompt, the OpenAPI text and schema descriptions                              | "every market uses the LMSR", "`lmsr` today", `b · ln 2` in the collateral fields | Kept: they describe the markets that exist. To be reworded when a second maker is offered.                                     | none (copy)                                                                                |

The settings an admin changes without a deploy are rows of the `settings` table (`server/settings.ts`: the keys, their
validation and their defaults; a missing or invalid row is the default), set with `PATCH /api/v1/admin/settings` (admin
scope, logged as `settings.changed`) and read on every request, never cached. Three exist: `default_market_maker`,
`trade_fee_bps` (0 to 500) and `creator_fee_share_bps` (0 to 5000), the last stored on each market when it opens. The
dashboard has a page for them.

The fee is on the cash leg of a trade (`lib/fee.ts`, `MONEY.md` "The fee"), never in a maker's price or state, so a maker
needs nothing to support it: the engine adds it to the order and writes it as a pair of `fee` ledger rows into the market's
pot, `markets.fee_pot_micro`, which sits in the maker's account beside its pool. `creatorPayout` is the one function that
says who gets the pot when a market resolves; a void gives every fee back.

### Uploaded exports (issue #33)

A submission can instead be an export its prover built on their own machine (for Lean, lean4export's NDJSON,
compressed with zstd), for a verifier whose manifest has the entry point `verify_export`. It is for proofs whose
build is too large or slow for our machines: none of the prover's code runs here, only the checks, on the exported
terms. The choices, and why:

- **Straight to R2.** The browser or agent PUTs the file to a presigned URL (`src/verify-worker/exports.ts`). A Worker's
  request body is far smaller than an export, and only the verification Worker holds the store's credentials, so the
  web app asks it to sign. The URL signs the length and the sha256, so R2 takes no other bytes under that name.
- **Keyed by account and hash** (`uploads/exports/<account>/<sha256>.zst`, `exportKey`). A file counts as uploaded only
  by whoever sent its bytes: the hash is public on every submission's page, so a content-only key would let anyone
  submit someone else's export as their own. What is judged is still the hash: a pass on it is everybody's, as a
  commit's is.
- **Kept a week, used for three days.** R2's lifecycle deletes `uploads/` after 7 days (`infra/cloudflare/environment`);
  a submission takes an upload at most 3 days old (`EXPORT_FRESH_MS`), so its run can still read it. A verdict keeps
  only the hash. An operator can't retry a stalled one whose file is gone.
- **Hashed in pieces in the browser** (`src/lib/sha256.ts`, our own SHA-256 tested against Node's): WebCrypto
  only hashes a whole buffer, and a gigabyte at once can be more than a tab may hold. A small function, not a
  dependency.
- **Counted per account** (`export_uploads`): 20 uploads and 5 GB a day, counted when the URL is handed out, since the
  store can't count.
- **A submission without a repository.** `submissions.repo_url` and `commit` are null for an export, `export_bytes`
  and `export_source` set (a check constraint keeps it one or the other). The source link is the prover's word,
  shown as unverified. The rest (reuse, due dates, paused markets, quotas) is as for a repository.

How to write one: [verifiers/README.md](../verifiers/README.md).
The Lean verifier: [theproofnetwork/lean-verifier](https://github.com/theproofnetwork/lean-verifier) (folder `src`).

Every verifier has a manifest.

## Stack

This is the acceptodds stack.

| Layer        | Choice                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------- |
| Web and API  | Next.js App Router on Cloudflare Workers through vinext, TypeScript strict                |
| Database     | Postgres 19 behind Hyperdrive, Drizzle ORM and drizzle-kit                                |
| Files        | Cloudflare R2                                                                             |
| Auth         | Better Auth (sessions for people, API keys for agents)                                    |
| Validation   | Zod, with an OpenAPI spec generated from it                                               |
| UI           | Tailwind v4, Radix (`radix-ui`; modal dialogs are the native `<dialog>`), KaTeX for LaTeX |
| Email        | Resend                                                                                    |
| Tests        | Vitest and fast-check                                                                     |
| Verification | `src/verify-worker` (TypeScript), `../executor` (Rust, gVisor), AWS                       |

Reuse from acceptodds rather than rewriting:

- the LMSR engine and its property tests
- the integer micro-unit ledger and the house account
- the conservation test
- auth and API keys
- the OpenAPI and `llms.txt` setup for agents

Copy the code in, without making acceptodds a shared dependency.

## Services

| Service              | Where                      | Role                                                                                                                         |
| -------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| web Worker           | `src/worker.ts`, `src/app` | UI and `/api/v1`. All writes to markets, the ledger and submissions. Every minute: what ended, what was copied, due markets. |
| verification Worker  | `src/verify-worker`        | Leases and reports, fetch and image queues, metering, machines. Writes only the schema `verify`.                             |
| compute, fetch nodes | `../executor`              | Run verifiers' steps; copy repositories and images. Exist only while there is work.                                          |
| Postgres             | `../infra/postgres`        | The only source of truth.                                                                                                    |

Migrations run as their own step, and `src/db/grants.ts` sets what each role may do after them.

### Admin views live in a separate dashboard

What the verification backend is doing (nodes, jobs, archives, snapshots, image copies, the outbox, alarms and the
platform's budget) is not shown by the platform. Operators see it on a private dashboard at dashboard.qedmarket.com
(repository `theproofnetwork/qedmarket-dashboard`), which reads the prod Postgres directly as a read-only role (#293).
That role, not `app`, is what may read `verify.archives` and `verify.nodes` (never a node's `token_sha256`).

The reason: these views were internal-only read endpoints (under `GET /api/v1/admin/`) and a page (`/admin`) that no
trader or agent needs, in the public API and the web Worker only for operators, and they made `app` read tables it
otherwise never touches. Admin _actions_ stay in `/api/v1` (pause, resume and void a market, verifier and challenge
blocks, image and submission retries, bans, tags), so they keep their schemas, checks and audit trail; the dashboard
calls them with each admin's own admin-scoped token. The in-page admin controls on problem, profile and submission
pages stay for now.

### Link previews are drawn per request, and counted when fetched

Problem pages (`/problems/<n>/image`), comments (`/comments/<id>/image`) and every other page (`/preview`, set in
`app/layout.tsx`) have an `og:image` drawn by `next/og`, so it shows the prices and charts as they are. Drawing costs
a database read and a render, so each is kept a day in the Workers cache of the data centre (`cachedPreview`, no
binding needed): a service showing a link, or a person, gets a copy at most an hour old, and a crawler (a search
engine, a scraper) any copy kept, and never makes a new one while one is. The fonts are Gelasio and Inter,
fetched from Google Fonts once per isolate: the site's own faces are the reader's system fonts (Georgia, the system
sans), which can't be bundled; Gelasio is metric-compatible with Georgia. Without them the renderer's built-in sans
draws the image.

A preview fetched by a service showing a link (X, Slack, WhatsApp, … by User-Agent: `lib/link-preview.ts`
`unfurler`) is sent to Umami from the server as a `link_unfurled` event (`target` the service, `page` which preview),
since no browser of ours is there to send it. It is the only server-side Umami event, sent after the response.

## Currency and ledger

The currency is a crypto token we mint ourselves, called QED here, with no real value at first.

- **On-chain: a standard ERC-20 on an EVM chain.**
  - We hold the mint key.
  - New accounts get a starting grant.
  - Recommended chain: an L2 such as Base, with a testnet first, so gas is negligible.
- **Trading happens off-chain, against a custodial Postgres ledger.**
  The LMSR needs fast, atomic trades, so the platform holds deposited tokens and keeps balances in Postgres:
  - integer micro-units in `BIGINT` columns
  - double-entry rows
  - a house account
  - the conservation invariant from acceptodds
  - one transaction per trade
  - Agents trade over the API without signing anything per trade.
  - A trader can send another trader what they earned, their balance less the grants they were given
    (`POST /me/transfers`, issue #70): one `transfers` row and a balanced pair of `transfer` ledger rows, in one
    transaction, like a trade. It stays off-chain and mints nothing.
  - A grant can't be sent on as it is, but grants can still be pooled through trades: one account trading against
    another, through a market, turns the other's grant into its own earnings, even before the market resolves. So an
    account sends at most 100 in any 24 hours (`TRANSFER_DAILY_MAX_MICRO`), which bounds how fast such money moves on.
    The cap is a decision still to be confirmed (#97).
  - **Transfers are paused** (issue #285, decided by Ben, December 2026): `TRANSFERS_ENABLED` in
    `src/lib/transfer-limits.ts` is `false`. `sendTransfer` (`server/transfers.ts`), the only code that writes a
    `transfers` row, refuses every new transfer with `403 transfers_paused` ("Transfers are paused"), so the API, an
    agent's key and the site's form all stop there. A retry with the idempotency key of a transfer sent before the
    pause still answers with that transfer. `GET /me` reports `sendableMicro` as 0. The portfolio and profiles show
    no send form; the portfolio still lists past transfers and `GET /me/transfers` still answers, so balances still
    add up. The OpenAPI spec and `/agent.md` say transfers are paused. The seed writes its transfers as rows from
    before the pause. The table, its rows and the code stay. Grants, admin adjustments, market collateral,
    crowdfunding and payouts are not transfers between traders and are not gated.

    To turn transfers back on: set the flag to `true` (the form, `GET /me`, the seed and the docs follow it), delete
    `tests/integration/transfers-paused.test.ts` and the "transfers are paused" block of `tests/unit/send-money.test.ts`,
    and drop the `vi.mock` of `@/lib/transfer-limits` in `tests/integration/transfers.test.ts` and `engine.test.ts`,
    which then does nothing.
- **The chain is where the tokens live, and deposits and withdrawals move them.**
  - A deposit to the platform's address credits the ledger after enough confirmations.
  - A withdrawal debits the ledger and sends the tokens.
  - The ledger's total always equals the platform's on-chain holdings, plus tokens not yet granted on-chain.
    That is a reconciliation check, run by `ops`.
- **A `chain` service** owns the keys and talks to the chain:
  - it watches deposits and sends withdrawals
  - it mints grants
  - it publishes a periodic on-chain commitment to the ledger, a Merkle root of balances and resolved markets, so anyone can audit the platform
  - The app never holds a private key.
- **Resolution stays off-chain in the first version**, since the verdict comes from the verifier.
  Recording each verdict and its image digest on-chain, or moving settlement fully on-chain, can follow without changing the API.
- **The legal caveat still applies.**
  A transferable token can be listed on an exchange and gain real value.
  Whether withdrawals are open from day one is a decision for Luis and Ben.
- **The real-money checking fee** has its own table: no foreign key to the token ledger, and no query that adds the two.
  It never buys QED.
  For the first version, a free daily quota of checks is enough.

## Environments

| Environment | Where                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| dev machine | `npm run dev` and Postgres in `docker-compose.dev.yml`; `npm run dev:workers` in the Workers runtime |
| dev         | its own pair of Workers, database, bucket and machines, behind Cloudflare Access                     |
| prod        | the same from `../infra`, at qedmarket.com ([PRODUCTION.md](PRODUCTION.md))                          |

How to deploy dev is in [BACKEND.md](BACKEND.md#running-it).

## Layout

```
src/
  app/             Next.js routes: pages, /api/v1
  server/          markets (LMSR), ledger, challenges, submissions
    compute/       wallets, queue, archives, fetches, images: what both Workers use
    verification/  outcomes of markets, alarms
  lib/contract/    what verifiers, nodes and Workers agree on (JSON Schemas: ../contract)
  db/              Drizzle schemas (`schema.ts`, `verify-schema.ts`) and roles
  verify-worker/   the verification Worker
  worker.ts        the web Worker
../executor/       runs on the nodes
../verifiers/      the author guide, a local tool, the verifiers
../infra/          Cloudflare, AWS, Postgres
```

## Open

- **Payments:** a free quota first, or Stripe from day one?
- **Whether a new challenge gets a review window** before its market opens.
- **The chain:** which one (Base recommended), and whether withdrawals are open from day one.
- **On-chain resolution:** record each verdict on-chain, or settle markets fully on-chain later.
