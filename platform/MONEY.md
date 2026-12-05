# The money model

Play money ("credits", `$𝕚`): where it comes from, where it sits, how it moves, and what holds after every
operation. This file says what the code does today. The invariants in `AGENTS.md` (2, 3, 4, 11) are the short form.
Tests check it (`tests/integration/money-*.test.ts`) and so does `npm run money:check`.

## Units and rounding

- Money is a whole number of micro-units (1 credit = 1,000,000), in a `BIGINT` column and a `bigint` in TypeScript.
  Shares are whole micro-shares: one share pays 1 credit, so a micro-share pays 1 micro-unit.
- A float meets money in one place: the market maker. Its cost function (for the LMSR, `C(q)`, in `number`:
  `lib/lmsr.ts`, trades below 2^53 micro-shares) is evaluated in a float and the result is rounded once, by the maker's
  `quote` (`server/makers/`), on the way to the database. Nothing else rounds money, but the fee below, which is
  integer arithmetic.
- Rounding goes to the market. A buy pays its cost rounded up, a sell receives its proceeds rounded down, a fee is
  rounded up, and a trade that would pay nothing is refused (`invalid_size`).

## Sources, sinks and stores

**Sources**, the only ledger rows with no other half:

- The starting grant, one `grant` row for each new account (`STARTING_BALANCE_MICRO`, 1,000 credits by default).

**Sinks**: none. No ledger row takes money out. Shares that end worthless are not a sink: what was paid for them
stays in the market's pool and pays the winners, and the rest goes to the market's funder (below).

**Stores**, all of them `accounts.balance_micro`:

| Store                     | What it holds                                                                                                                                                                                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account cash              | A trader's or an agent's balance.                                                                                                                                                                                                                              |
| Market pool (the maker)   | One house account for each market. The funder's collateral `K` plus the cost of every trade, and the fee pot beside them. The maker's value for its state (`C(q)` for the LMSR) plus rounding, plus the pot, plus the escrow, while open; 0 once it has ended. |
| Collateral                | Inside the pool. The `collateral` rows mark the deposit; the funder gets the pool's remainder back at the end.                                                                                                                                                 |
| Fee pot                   | Inside the maker's account, counted apart by `markets.fee_pot_micro`: every fee the market's orders paid (#408). Paid out at the end, 0 after.                                                                                                                 |
| Treasury `house:treasury` | Made empty the first time it is needed. Receives the fees a resolved market's funder is not paid, and a gift market's remainder. Pays what a void cannot take back and a gift market's collateral, so it can go below 0.                                       |
| Dust                      | The rounding of each trade, at most 1 micro-unit an order plus 1 for the collateral. It stays in the pool (see below).                                                                                                                                         |
| Positions                 | Not money: claims on the pool, 1 per winning share. The pool always covers the larger side.                                                                                                                                                                    |
| Escrow                    | The cash held for open buy limit orders (#219): inside the maker's account, counted apart by `resting_orders.escrow_micro`. Back to its owner when the order fills, is cancelled, or the market ends.                                                          |

The funder of a market is its creator, except for a gift market (#411): an account with a free creation gets the
standard collateral from the treasury, the market records it (`markets.collateral_sponsor_id`), and the treasury, not the
creator, gets the remainder back and is the one the fee pot's creator payout goes to.

Dust goes where the pool's remainder goes. A resolution pays the winners, then sends everything left in the pool,
dust included, to the market's funder (the fee pot is paid out by its own rule, below). A void gives each account back
exactly what its orders cost, and the fees on them, so nothing is left over.

## The rule

After every operation, the sum of all stores is the sources minus the sinks, to the micro-unit. Today that is: the
balances of all accounts, pools and treasury included, add up to everything ever granted.

It holds because each `credit` writes a ledger row and the balance together, every row but a grant is half of a
pair of equal and opposite amounts written in the same transaction, and a refused operation rolls back. Market rows
are locked before account rows, accounts in id order (`engine.ts`, `ledger.ts`). An order on a market with a book locks
the market, then every account it meets (its own, the maker's and the owners of the resting orders it fills) in one
statement in id order, then those accounts' positions of the market ordered by account and outcome (`limit-orders.ts`).
Resolve and void lock positions before accounts, which is safe under the market's lock.

## How each operation moves money

| Operation            | Ledger reason | What moves                                                                                                                                                                                              |
| -------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New account          | `grant`       | The grant is made (a source).                                                                                                                                                                           |
| Open a market        | `collateral`  | The funder pays the collateral `K` (stored on the market) into the new pool.                                                                                                                            |
| Buy or sell          | `trade`       | The cost moves between trader and pool; a sell is a negative cost. No position goes below 0.                                                                                                            |
| Its fee              | `fee`         | With the trade, when the fee is above 0: from the trader to the maker's account, into the market's fee pot.                                                                                             |
| Rest a buy           | `escrow`      | A limit buy that does not cross: its cash at its limit price, for what is left of it, from the account to the maker's account (#219). A sale moves no money: its shares are locked.                     |
| Fill a resting order | `trade`       | Between the two accounts at the resting order's own price, in one pair of rows with the maker's, out of the buyer's escrow; two buys make a pair (the pool grows by 1 a pair), two sales hand one back. |
| Cancel, or the end   | `escrow`      | The escrow back to its owner, whoever ends the order: its owner, a resolve (before the winners are paid), a void (before the refunds).                                                                  |
| Close a pair         | `redeem`      | In the order that left a YES and a NO share together: the pool pays the account 1 for each pair, at no fee.                                                                                             |
| Resolve YES or NO    | `settlement`  | The pool pays each winning share 1, positions are cleared, the rest of the pool goes to the funder.                                                                                                     |
| Its fee pot          | `fee`         | At the same time: out of the pot to the funder (its loss repaid, its share) and to the treasury (the rest).                                                                                             |
| Void (admin)         | `refund`      | Each account gets back its net cost and fees, less its redeems; one that gained pays back as far as it can; the treasury pays the rest.                                                                 |
| Send money           | `transfer`    | Sender to recipient. Paused today (#285).                                                                                                                                                               |
| Ban, pause, block    | none          | Nothing moves. A ban leaves balance and positions as they are, and the account still receives payouts, refunds and transfers.                                                                           |

## The fee (#408)

An admin sets the fee, `trade_fee_bps`, from 0 to 500 basis points (5%), 50 (0.5%) when unset,, in `PATCH /api/v1/admin/settings`
(`server/settings.ts`). The fee of a trade is on its cash leg, never in the market maker's price or state:

    fee = ceil( f * min(a, 1 - a) * shares ),   f = bps / 10000,   a = cost / shares

In integers, with `cash` the absolute cost of the trade: `ceil(bps * min(cash, shares - cash) / 10000)` (`lib/fee.ts`
`tradeFeeMicro`). A buy pays it on top of its cost, a sell has it taken out of its proceeds, so it is never more than
the cash. It is small where a price is near 0 or 1 and largest at 50%, where the trade risks the most. It is rounded up
and read under the market's lock, as the cost is: the quote shows the number the order then charges unless the setting
changed in between. `maxCostMicro` bounds the trade's cost alone; the fee is on top of it. A redeem has no fee of its
own: the pairs pay exactly 1 each, and buying the other side of a position costs the same fee as selling it, to within
the micro-unit.

The fee goes into the market's pot, held in the maker's account and counted by `markets.fee_pot_micro` (the maker's
price and state never see it). When the market resolves, `creatorPayout` (`lib/fee.ts`, the one place the rule is
written) divides what the maker holds. With `K` the collateral, `remainder` the maker's balance less the pot after the
winners are paid, `pot` the pot and `s` the creator's share, in basis points, that the market stored when it opened
(`creator_fee_share_bps`, from 0 to 5000):

    used     = min(pot, max(0, K - remainder))     the loss the fees repay
    share    = floor((pot - used) * s / 10000)
    creator  = remainder + used + share
    treasury = pot - used - share

At the default share of 0 this is `max(remainder, min(K, remainder + pot))`: the fees repay the creator's loss up to its
collateral and no more, and what is left, the whole pot when the traders lost to the market, goes to the treasury. A
creator never earns from fees at a share of 0. With a share, it earns that part of the fees left after its loss on top.
The creator in this section is the market's funder: for a gift market it is the treasury, and the whole pot stays with it.
A change of the setting touches only the markets opened after it, and a market keeps its own share and maker type.

A void gives every account its cost and its fee back, the funder its collateral, and keeps no fee: it is the refund of
every order, and the pot is paid out with it.

## What must hold

`npm run money:check` checks these on a real database, and the property tests check them after every step:

1. The balances add up to the grants, the ledger adds up to the same, and each account's balance is its ledger rows. The
   same after every fee.
2. The ledger rows of each market, and of each transfer, add up to zero.
3. No balance is below 0, the treasury's excepted. No position is below 0.
4. An open market's maker holds its pool, its fee pot and the escrow of its open buy orders. The pool is the maker's value for the state (`C(q)` for the LMSR)
   plus dust: from 0 to one micro-unit for each order and one more. It covers the larger outcome's shares, and each
   outcome's positions add up to its shares. The pot is the sum of the fees of the market's orders, and each order's fee
   is what its `fee` ledger rows took. This is the contract of every maker, not the LMSR's alone: it is also what lets a
   YES and NO pair be closed for one unit from the pool whichever maker prices (`server/makers/types.ts`, checked on each
   registered type by `tests/helpers/maker-conformance.ts`).
5. An ended market's pool and fee pot are 0 and it has no position.
6. Rounding never favours the trader: buying and selling back and forth never gains, one trade cut into many never
   gains, and a YES and a NO share together cost at least the 1 they pay. A creator who trades alone in their own
   market ends with exactly what they began with, at a fee of 0; with a fee, with less, never more.
7. The same operations on a fresh database give the same balances.
8. A redeem moves 1 micro-unit from the pool to the account for each micro-pair, and takes the pair out of both of the
   account's positions and out of both of the market's share counts. Nothing is rounded, the price does not move, and
   the pool still holds `C(q)` plus the same dust (`C(q − (1, 1)) = C(q) − 1`). After an order or a cancel no account holds a YES and
   a NO of one market together. Each order's `redeemed_micro` is what its `redeem` ledger rows paid.
9. Buying the side opposite to one held and redeeming leaves the account with the cash that selling the shares held
   would (to within the micro-unit, which goes to the market), fee included. A redeem closes only shares that are free:
   those an open sale holds are not, so a redeem never touches a resting order. It has no fee of its own.
10. The fee depends on nothing but the trade and the setting: the same orders at any fee leave the same prices and the
    same shares. At resolve the funder is paid `remainder + used + share` and the treasury `pot - used - share`; at a
    void no fee survives. The property tests run every market maker there is at fees of 0, 1% and 5%, and at shares of 0
    and 50%.

11. Limit orders (#219, `lib/matching.ts`, `limit-orders.ts`): the maker's balance is its pool, its fee pot, the escrow
    and dust. An open market's escrow is the sum, over its open buy orders, of `ceil(limit * remaining / 100)` micro-units
    (`escrow_micro`), and an order that is not an open buy holds 0. An open sale holds shares, not cash: an account's
    open sales never add up to more than the shares it holds, and no sale can take shares an open sale holds. An order
    is filled at the price of the resting order it meets (never worse than its own limit), in price order, then in time
    order (`seq`) at equal prices; a resting order is met before the maker's level at the same price; an order never meets
    its own account's resting order (`self_cross`). The cash of a fill is exact and telescopes (`cashAt(P, remaining) -
cashAt(P, remaining - t)`), so a resting buy never pays more than its escrow; only what the maker's levels take is
    rounded, once for the whole order, in the maker's favour, as a market order's cost is (rounding clause 6 and the slack of
    clause 4 count the incoming orders, not the resting parties). The fee is on the incoming order's whole cash and never
    on a resting order. After the order every account it touched has its free pairs closed (clause 8), the resting owners
    too, on the row the fill wrote for them (`orders.resting_order_id`, left out of the tape and the price history). A
    resolve or a void closes every open order, returns every escrow to its owner, and then pays as before: afterwards the
    market holds no open order and no escrow. A pause refuses a new order and allows a cancel. The resting orders are the
    real depth of the fade (item 12): a place or a cancel runs it in the same transaction, after the fill, and the maker's
    pulled or re-quoted levels change neither its pool nor any escrow.

12. A fade moves no money (#219). A book market whose maker pulled its quotes (all of a side, or a quarter of them a step
    in the gradual fade) or re-anchored still holds its pool, and what its posted and held levels can lose at the worst
    never exceeds the maker's collateral `K` (exposure plus posted reserve `≤ K`): the shelf is not a store, so no ledger
    row is written for a fade, and resolve and void pay out of the same pool as before, whatever part of a side is
    pulled. Only unfilled levels are pulled, always whole (a level is never cut), and the filled prefix of each side stays,
    so a layer's position and cash are the same before and after a pull or a re-quote; nothing is refunded early. A
    re-quote and a re-anchor are made only within `K`. A consolidation (when the layers run out) folds what the layers
    hold into frozen layers with the same positions and the same cash rounded down once (by under a micro-unit, in the
    maker's favour), so the maker's value for the state never rises above what it holds. The audit of a fade is `book_fade_events`, which no balance
    reads. `money:check` reads every layered book against `K`; the fuzz runs a scenario with the gradual fade and no
    hold (`F-219-fuzz-fade`).

## The money fuzz (#219)

The pieces of the book market (the maker, limit orders, the fee, the redeem, a reversible fade) are tested one by one.
`tests/integration/book-fuzz.test.ts` (its parts in `tests/integration/fuzz/`) tests them together, because money is what
must never break. It is a model-based property
test (fast-check, `fc.commands`) on a real database: a few traders and markets (every registered maker, so the book as
soon as it is registered; the test-only hyperbolic maker; fees from 0 to 5%; a creator's share) and random sequences of
what people and admins do, at the edges: one micro-share, a cost that rounds to nothing, the price a book ends at (99%
and 1%, one micro-share either side), exactly the whole of what the maker takes or of a position, buying the other side
(a redeem), a slippage limit, a retry with its key and the same key for another size, resolve YES and NO, void with and
without a shortfall, pause, a changed fee or share, a ban, a new market, and two operations started together
(`Promise.all` on separate connections: two orders on one market, an order and the resolution, a retry racing itself).

After every step:

- the database equals the model written in `fuzz/model.ts`: balances, positions, share counts, fee pots, status, and `b`
  (invariant 4), and what each order costs equals what the maker prices for the state the model has;
- rules 1 to 5 and 8 hold, read from the database alone, each assertion naming its rule, and `npm run money:check`
  finds nothing: the balances and the ledger add up to the grants (invariant 11), no balance, position or share count
  is below 0, an open maker holds its pool and its pot and the pool covers the larger outcome, an ended market holds
  nothing; for the LMSR and the book the price shown is the LMSR's curve and the pool is at least its cost;
- an operation that was refused or did nothing left every table as it was (a fingerprint before and after);
- two operations started together equal one of the two serial runs.

At the end every market is resolved or voided and the same checks run again, so a payout is checked against the model.

CI runs a list of fixed seeds and a few runs on a seed drawn then; the seed, and the shrunk list of commands on a
failure, are printed. For a long run, or to run a failure again:

    npm run fuzz:book -- --seed=<n> --runs=5000 [--commands=<n>] [--path=<fast-check's path>]

**When a feature of the market lands**, add it to `FEATURES` in `fuzz/features.ts`: how to tell the build has it (a table,
a function the engine exports), then its `wiring`: the tables it writes, what it holds in a maker's account besides the
pool and the pot (the escrow of a resting buy, which rule 4 must be told), and its commands. A command is an
`Ev` in `fuzz/events.ts` (`run` calls the engine, `apply` says what the model should hold after it, so that a pair can be
tried in either order) and a class in `fuzz/commands.ts`. Until a feature that is in the build is wired,
`F-219-fuzz-coverage` fails and names it; one that is not in the build is skipped, and the run prints which. A failing
run is a finding: reproduce it with the seed and write the smallest failing case as a test, do not weaken a rule.

## Not yet

Named here so that the rule has a place for them (#363):

- A daily bonus (#223), a source. A funded treasury (#195). Crowdfunded collateral (#196). Account deletion (#360).
  Deposits (a source) and withdrawals (a sink) once the chain service exists.

## Where the code differs from other documents

- `AGENTS.md` invariant 11 says grants come from the treasury and fees return to it. Today every grant is minted
  (a `grant` row with no other half). Fees (#408) do reach the treasury, but only what a resolved market's funder is
  not paid, and a gift market's remainder; the treasury pays what a void cannot take back and a gift market's collateral.
- Invariant 3 names crowdfunders. Only the creator pays collateral today (the treasury, for a gift market).
- `engine.ts` says the maker's balance is always `C(q)`. It is the maker's value plus dust plus the fee pot plus the
  escrow of the open buy orders.
- `ARCHITECTURE.md` says the ledger equals the chain's holdings. There is no chain yet.
