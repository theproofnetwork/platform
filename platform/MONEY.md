# The money model

Play money ("credits", `$𝕚`): where it comes from, where it sits, how it moves, and what holds after every
operation. This file says what the code does today. The invariants in `AGENTS.md` (2, 3, 4, 11) are the short form.
Tests check it (`tests/integration/money-*.test.ts`) and so does `npm run money:check`.

## Units and rounding

- Money is a whole number of micro-units (1 credit = 1,000,000), in a `BIGINT` column and a `bigint` in TypeScript.
  Shares are whole micro-shares: one share pays 1 credit, so a micro-share pays 1 micro-unit.
- A float meets money in one place. The market maker's cost function `C(q)` is evaluated in `number`
  (`lib/lmsr.ts`, trades below 2^53 micro-shares) and its result is rounded once, by `costToMicro`, on the way to the
  database (`lib/money.ts`). Nothing else rounds money.
- Rounding goes to the market. A buy pays its cost rounded up, a sell receives its proceeds rounded down, and a trade
  that would pay nothing is refused (`invalid_size`).

## Sources, sinks and stores

**Sources**, the only ledger rows with no other half:

- The starting grant, one `grant` row for each new account (`STARTING_BALANCE_MICRO`, 1,000 credits by default).

**Sinks**: none. No ledger row takes money out. Shares that end worthless are not a sink: what was paid for them
stays in the market's pool and pays the winners, and the rest goes to the market's funder (below).

**Stores**, all of them `accounts.balance_micro`:

| Store                     | What it holds                                                                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account cash              | A trader's or an agent's balance.                                                                                                                                                   |
| Market pool (the maker)   | One house account for each market. The funder's collateral `K` plus the cost of every trade. `C(q)` plus rounding while open, 0 once it has ended.                                  |
| Collateral                | Inside the pool. The `collateral` rows mark the deposit; the funder gets the pool's remainder back at the end.                                                                      |
| Treasury `house:treasury` | Made empty the first time a void needs it. It pays what a void cannot take back and the collateral of a gift market; the only credit is that market's remainder. It may be below 0. |
| Dust                      | The rounding of each trade, at most 1 micro-unit an order plus 1 for the collateral. It stays in the pool (see below).                                                              |
| Positions                 | Not money: claims on the pool, 1 per winning share. The pool always covers the larger side.                                                                                         |
| Escrow                    | None today.                                                                                                                                                                         |

The funder of a market is its creator, except for a gift market (#411): an account with a free creation gets the
standard collateral from the treasury, the market records it (`markets.collateral_sponsor_id`), and the treasury, not the
creator, gets the remainder back.

Dust goes where the pool's remainder goes. A resolution pays the winners, then sends everything left in the pool,
dust included, to the market's funder. A void gives each account back exactly what its orders cost, so nothing is
left over.

## The rule

After every operation, the sum of all stores is the sources minus the sinks, to the micro-unit. Today that is: the
balances of all accounts, pools and treasury included, add up to everything ever granted.

It holds because each `credit` writes a ledger row and the balance together, every row but a grant is half of a
pair of equal and opposite amounts written in the same transaction, and a refused operation rolls back. Market rows
are locked before account rows, accounts in id order (`engine.ts`, `ledger.ts`).

## How each operation moves money

| Operation         | Ledger reason | What moves                                                                                                                    |
| ----------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| New account       | `grant`       | The grant is made (a source).                                                                                                 |
| Open a market     | `collateral`  | The funder pays the collateral `K` (stored on the market) into the new pool.                                                  |
| Buy or sell       | `trade`       | The cost moves between trader and pool; a sell is a negative cost. No position goes below 0.                                  |
| Close a pair      | `redeem`      | In the order that left a YES and a NO share together: the pool pays the account 1 for each pair, at no fee.                   |
| Resolve YES or NO | `settlement`  | The pool pays each winning share 1, positions are cleared, the rest of the pool goes to the funder.                           |
| Void (admin)      | `refund`      | Each account gets back its net cost less its redeems; one that gained pays back as far as it can; the treasury pays the rest. |
| Send money        | `transfer`    | Sender to recipient. Paused today (#285).                                                                                     |
| Ban, pause, block | none          | Nothing moves. A ban leaves balance and positions as they are, and the account still receives payouts, refunds and transfers. |

## What must hold

`npm run money:check` checks these on a real database, and the property tests check them after every step:

1. The balances add up to the grants, the ledger adds up to the same, and each account's balance is its ledger rows.
2. The ledger rows of each market, and of each transfer, add up to zero.
3. No balance is below 0, the treasury's excepted. No position is below 0.
4. An open market's pool is `C(q)` plus dust: from 0 to one micro-unit for each order and one more. It covers the
   larger outcome's shares, and each outcome's positions add up to its shares.
5. An ended market's pool is 0 and it has no position.
6. Rounding never favours the trader: buying and selling back and forth never gains, one trade cut into many never
   gains, and a YES and a NO share together cost at least the 1 they pay. A creator who trades alone in their own
   market ends with exactly what they began with.
7. The same operations on a fresh database give the same balances.
8. A redeem moves 1 micro-unit from the pool to the account for each micro-pair, and takes the pair out of both of the
   account's positions and out of both of the market's share counts. Nothing is rounded, the price does not move, and
   the pool still holds `C(q)` plus the same dust (`C(q − (1, 1)) = C(q) − 1`). After an order no account holds a YES and
   a NO of one market together. Each order's `redeemed_micro` is what its `redeem` ledger rows paid.
9. Buying the side opposite to one held and redeeming leaves the account with the cash that selling the shares held
   would (to within the micro-unit, which goes to the market). A redeem never touches resting orders, a reserve or a
   fee, none of which exist yet.

## Not yet

Named here so that the rule has a place for them (#363):

- **Resting orders (#219):** a store for money held for open orders. The rule then reads: balances + resting orders +
  pools = sources - sinks.
- A daily bonus (#223), a source. Fees and a funded treasury (#195). Crowdfunded collateral (#196). Account deletion
  (#360). Deposits (a source) and withdrawals (a sink) once the chain service exists.

## Where the code differs from other documents

- `AGENTS.md` invariant 11 says grants come from the treasury and fees return to it. Today every grant is minted
  (a `grant` row with no other half), no fee is charged, and the treasury receives only what a gift market has left.
- Invariant 3 names crowdfunders. Only the creator pays collateral today (the treasury, for a gift market).
- `engine.ts` says the maker's balance is always `C(q)`. It is `C(q)` plus dust.
- `ARCHITECTURE.md` says the ledger equals the chain's holdings. There is no chain yet.
