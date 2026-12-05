# Market maker: from the LMSR to an order book (research and spec, #219)

Status: draft for discussion. Nothing here is built. It covers #219 and, as the owner asked, the collateral
shown and the price-impact line (#386), the spread, and closing opposite positions (#218).
Numbers marked "computed" come from closed forms checked with a small plain-node script (see the last section).
Claims about papers and products name a source that was opened; anything else is marked "not verified".
The first draft called this the ladder; the code calls it the book. The book is the maker's own standing offers, the
start of a real order book; a level is one price level in it; a level boundary is a price where its cash equals the LMSR's.

## 1. Summary

1. Studied, yes: the LMSR is a cost-function market maker [1][2][3][4]; liquidity-sensitive versions exist [5]; an AMM as a
   book of limit orders is how Uniswap v3 describes range orders [8]; hybrids run (Manifold fills limit orders before
   its AMM [15]; Polymarket moved from an AMM to an order book in late 2022 [13][14]).
2. The bridge in #219 holds at the level of the maker's state: the book's cash equals the LMSR's at every level boundary and
   is at least it in between, so the loss stays at most `b·ln 2` (section 3). Trade by trade the wording is false (3.3).
3. A spread repays the subsidy only with huge turnover: `K/δ` is 20,000 of volume for `K = 100` at 0.5% (200 times `K`); a one-way
   move to 90% has a volume only 2.7 times its loss. Measure real turnover before choosing `δ` (section 5, 9).
4. Pair redeem stays exact: 1 credit per pair, no fee, price unchanged. A fee of the form `f·min(p, 1−p)·shares` (Polymarket's
   [12]) makes "sell YES" and "buy NO and redeem" cost the same (section 6).
5. A real order book loses what the code reads today: a YES price at every due date (`𝔼`, cards, sparklines), a quote by formula, and a
   seller for a prover to buy from. Keep the tails of the maker's book, add a reference-price rule, switch only above a measured
   depth (section 7).
6. Order: #363 step 1, #218, the fee, the book as a pure module with the bridge as a property test, shadow mode, limit
   orders, a reversible fade (7.1); #363 step 2 is where the matcher belongs (section 9).
7. Price impact (computed, `b = 144.27`): from 50%, 10 units move YES to 53.35% and 100 units to 75.00% (the hand numbers are right);
   one share moves 0.173 points. #386 breaks two assumptions: equal weights in `forecast.ts`, and no collateral column on
   `pending_markets` (section 10).

## 2. What is known

### 2.1 Foundations

- **Market scoring rules** (Hanson, draft January 2002, Journal of Prediction Markets 2007 [1]). Anyone may change the
  current report and is paid by a proper scoring rule, as long as they pay the last reporter. The cost of the rule
  "depends only on the informativeness of the last report given it, relative to its starting position, and does not
  otherwise depend on how often or how many people use it" [1]. The 2003 paper puts the logarithmic rule's worst
  case at `b` times the entropy of the starting distribution [2]: for a binary market at 50%, `b·ln 2`.
- **Utility view** (Chen and Pennock, UAI 2007 [3]). Market makers that quote their risk-neutral prices have bounded
  loss under stated conditions. The LMSR is the negative-exponential-utility market maker. For a fixed bound on
  worst-case loss, some designs are deeper near 50% and some near the extremes, "but no market maker can exhibit
  uniformly greater liquidity in all regimes" [3].
- **Convex optimisation view** (Abernethy, Chen and Wortman Vaughan, ACM TEAC 2013 [4], abstract only). Markets that meet
  intuitive conditions must price by a convex cost function; this gives efficient markets over large outcome spaces
  and a link to online learning. The paper body was not read.
- **Loss and sensitivity, what we can state.** With cost `C(q) = b·ln(e^{q_y/b} + e^{q_n/b})`, the price moves by
  `∂p/∂q = p(1−p)/b` per share. The worst case is `b·ln 2` (also [5]: "worst-case loss b log n ... achieved from
  identical prices"). If the final price `p` of the outcome that wins is known, the maker's loss is `b·ln(2p)`, so it
  gains when the winner was the underdog. If final prices are calibrated, the expected loss is `b·(ln 2 − H(p))`: 0
  at 50%, 18.9 at 75%, 53.1 at 90%, 91.9 at 99% for `K = 100` (computed). The loss is the information the market
  learned, paid for by the creator.

### 2.2 Liquidity that grows, and fees

- **Liquidity-sensitive LMSR** (Othman, Pennock, Reeves, Sandholm, EC 2010, ACM TEAC 2013 [5]). `b(q) = α·Σq_i` grows
  with the shares outstanding. Loss is bounded by the cost of the starting state (Proposition 4.9). Prices can sum
  to more than 1, and the paper proves this is unavoidable: no market maker is path independent, translation
  invariant and liquidity sensitive at once [5]. It can run at a profit.
- **Fees that feed liquidity** [5]: a market maker "can charge a 3% fee, but only keep 1%, putting the other 2% towards
  increasing liquidity" (an idea credited there to Todd Proebsting); the paper notes this distorts prices towards `1/n`.
- **Fees in cost-function markets** (Bhaskara, Frongillo, Lindgren, Papireddygari, arXiv 2311.08725 [9], first half read).
  Liquidity providers submit cost functions that run "in parallel"; Uniswap v3's buckets are a special case; for three
  or more outcomes four natural fee axioms cannot all hold. For two outcomes (our case) they can.
- **Withdrawing a subsidy.** In the market-scoring-rule view the cost is set by how informative the last report is [1]:
  it is spent as information is paid for, not a deposit. Nothing opened describes taking the LMSR's subsidy back in
  steps, which is why section 3 builds it from levels.

### 2.3 AMM and order book together

- **Book of limit orders.** Uniswap v3: liquidity providers bound their liquidity "within an arbitrary price
  range"; "positions on very small ranges act similarly to limit orders: if the range is crossed, the position flips from
  being composed entirely of one asset, to being composed entirely of the other" [8]. A range order is a level.
  A Manifold user asked for the same (a market on "Uniswap v3 style" liquidity, resolved NO for inactivity;
  not built as far as the page shows) [15].
- **Double auction versus market maker.** In a simulation based on a lab experiment (Klingert and Meyer, JASSS 2018 [7]),
  the LMSR made about 35 trades per run against about 11 for the double auction and had a price standard deviation
  of 2.2 against 13.8; accuracy had no clear winner and depended on information and trader types. Correction to the
  brief: Brahma, Das and Magdon-Ismail (arXiv 1009.1446 [6]) compare the LMSR with a Bayesian market maker, not with a
  double auction. A lab comparison of AMM and double auction (Neugebauer and Xu, SSRN 4644445) could not be opened:
  not verified.

### 2.4 What products did

| Venue | What the opened sources show |
| --- | --- |
| Polymarket | Until late 2022 a fixed-product AMM (Gnosis's contract) with a fee "typically 2%" to liquidity providers, then a gradual move to an order book [14]. In a study of 3,921 liquidity-provider/pool pairs (each with fees above $10), 31.4% were profitable; fees did not cover impermanent loss, which became real when liquidity was withdrawn [14] (a master's thesis, not peer reviewed). Today's book: displayed price is the midpoint; "if the spread is wider than $0.10, the last traded price is shown instead"; an empty, never-traded book returns 0.5 [13]. A rewards program pays resting orders near the midpoint [14]. |
| Gnosis / Omen | The fixed-product market maker pools outcome tokens. `removeFunding` pays back outcome tokens in the pool's ratio, not collateral; fees go to a pool paid out to providers [11]. So a provider who leaves holds the losing side. |
| Augur | An order book for every market from the start; shares come into existence as complete sets when matched orders escrow 1 unit; the engine "sequesters the minimum amount of shares and/or cash needed to cover the value at risk"; the creator sets a creator fee paid at settlement [10]. |
| Manifold | "Trades are first filled against limit orders, then against the AMM"; the creator's creation cost goes into the AMM as liquidity; the creator can withdraw liquidity they added; other providers get back "some of their mana ... if there's any left over" [15]. This is the hybrid this spec proposes, with a constant-product AMM instead of a bounded one. |
| Kalshi, PredictIt | Not verified: their pages could not be opened from here (connection refused, or a login wall). |

What went wrong, as far as the sources show: the AMM's providers lost to informed traders and to resolution
(Polymarket, Omen) because their loss was not bounded in advance and they could only leave with the losing token.
The LMSR book differs on both: the loss is bounded by `b·ln 2` before anyone trades, and unfilled levels are plain cash.
Nothing opened says what the creators' funds were used for after a switch; that part is open.

## 3. The exact bridge, as a lemma

### 3.1 Setup

`p` is the YES price, `d = q_yes − q_no`, `F(d) = b·ln(1 + e^{d/b})`. Buying YES from `p1` to `p2` takes
`b·(logit p2 − logit p1)` shares and costs `F(d2) − F(d1) = b·ln((1−p1)/(1−p2))`. A pair identity makes the NO
side the mirror image: `C(q + t·(1,1)) = C(q) + t`, so everything depends on `d` once pairs are set aside.

Take prices `p_0 < p_1 < … < p_n` (1% steps, 1% to 99%). Level `k` has size `s_k = b·(logit p_k − logit p_{k−1})` and cost
`c_k = b·ln((1−p_{k−1})/(1−p_k))`, so its price is `a_k = c_k / s_k`, strictly between `p_{k−1}` and `p_k`. Above the start
price the levels are asks for YES; each filled level turns into a bid for the same shares at the same price (and the
levels below the start are the mirror image). Matching is by price: the best level first, a partial fill at the level's
price.

### 3.2 Lemma and proof

**Lemma.** Under price priority: (1) the filled levels always form a prefix (all levels before `k` full, level `k`
partly filled, the rest empty). (2) The maker's cash is a function `P(d)` of its net position only, the piecewise-linear
interpolation of `F` at the level boundaries `d_k = b·logit p_k`. (3) `P(d_k) = F(d_k)` at every level boundary and `P(d) ≥ F(d)` in between,
by about `s_k²·p(1−p)/(8b)` in level `k` at most. (4) So the maker's loss on either outcome is at most the LMSR's at the same `d`,
hence at most `b·ln 2`; with the book cut at 99% it is at most `b·ln(2·0.99) = 98.55` for `K = 100`.

*Proof.* (1) Each fill takes the best price, and a bid exists only for shares a level has sold, so the filled part of a
side is built up and taken apart from the boundary outward. (2) Each level has a constant price, so cash is additive over
levels and does not depend on the order of the fills. (3) `F` is convex (`F'' = p(1−p)/b > 0`) and `P` is its chord
through the level boundaries, which lies on or above it. (4) The maker's payout depends only on `d`, as in the LMSR; its cash is at
least the LMSR's. ∎

Computed checks (`b = 144.27`, 1% levels, 2,000 random sequences of 40 moves of the net position `d`; the book is modelled
by its state function `P(d)`, which the proof justifies; a fill-by-fill simulation is step 5 of section 9): 0 cases with
the book's cash below the LMSR's; the gap was at most 0.126 credits; at six level boundaries checked it was zero (to 1e-9); the worst
loss seen was 98.548 against a bound of 100. The middle level (50–51%) has 5.77 shares and costs 2.91; the
widest gap per level is 0.126 at the ends (1–2% and 98–99%), 0.007 in the middle. With 0.5% levels the worst gap halves
to 0.063; with 2% levels it doubles to 0.256 (computed).

### 3.3 What is not true: the literal wording in #219

"Inside a level the buyer pays the level's average, which is never less than the curve" holds for a buy that starts
at a level's lower boundary, not for every buy. Counterexample, level 50–51%, `b = 144.27`: 5.7715 shares, cost 2.9146, price
50.500%. An earlier buyer takes the first 90%: pays 2.6232, the curve would charge 2.6206 (0.0026 more). A second buyer
takes the last 10% of the level: pays 0.2915, the curve would charge 0.2941 (0.0026 less). The maker's total is the
same either way and equals the chord, so the maker is never worse off; the first buyer pays for the second. The
rounding of levels to integer micro-units goes in the maker's favour (ask cash rounded up, bid cash rounded down per
fill, as `costToMicro` does), so splitting a buy can only cost up to one micro-unit more per piece.

### 3.4 Escrow and withdrawing levels

- **Reserve.** The book's reserve is what it can still lose: the loss its present position already carries
  (`b·ln(2p)` for the outcome that would hurt) plus, for each remaining level, `s_k·(1 − a_k)` on asks and `s_k·a_k` on
  bids. The asks from price `p` up to 99% add up to `b·ln(0.99/p)` (computed: 98.55 from 50%, 30.74 from 80%, 13.75
  from 90%, 5.95 from 95%, for `K = 100`). It is the same number as the cash a fully collateralised order book would escrow for those
  asks (Augur's "value at risk" [10]).
- **One reserve for both sides.** Asks above the price and bids below it cannot both lose at once, because filling one
  side first needs the other to be unwound. A book must therefore be one object with one reserve of at most
  `b·ln 2`, not 98 independent orders, which would escrow about twice that.
- **Withdrawing an unfilled level** can only lower the worst case: it removes a future sale, and the loss difference
  to the LMSR at the same traded volume is `−Σ s_k(1−a_k)` over the removed levels. The creator would get back
  the difference between the old reserve and the new one; 7.1 does not pay it out early, so a fade-in needs no new money.
  Matched shares are real shares and stay where they are.
- **Withdrawing a bid** (a filled level's buy-back) keeps the short position and frees no cash; it only takes away
  an exit for sellers. Treat bids as not withdrawable except together with the ask side.
- **The cliff.** Withdrawing all levels at once leaves a market with a price only if real orders exist. Section 7 gives
  the rules to avoid that.

## 4. What changes in the invariants and the lock order

| Rule | Today | With a book and limit orders |
| --- | --- | --- |
| 2: integer micro-units | One float evaluation per trade, rounded once at the boundary | The book's levels are computed once when the market opens and stored as integers (size, cost, filled). A fill is integer arithmetic on stored rows: the float disappears from the trade path. Rounding stays in the maker's favour. |
| 3: the house is an account; balances + `C(q)` conserved | Maker balance = `C(q)` up to rounding | `balances + escrow of resting orders + book cash + fee pot` conserved; the maker account holds the last three. A trader's resting buy escrows price × size, a resting sell locks shares (no naked shorts stays). #363's model must list "resting orders" and "fee pot" as stores. |
| 4: `b` never changes | `b` stored on the market | `b` is baked into the stored levels; a filled level never changes. An unfilled level may be withdrawn, never re-priced. Adding liquidity later is the creator posting new levels as ordinary limit orders. |
| 11: fixed supply; every payout covered by tokens locked in its market | Payout ≤ `C(q)` | Payout of a YES win is `d` (what the book sold net), covered by book cash plus reserve. The text "fees go back to the treasury" needs one added sentence: a market's fees first repay its creator's realised loss (section 5). |

**Lock order.** Today: `lockMarket`, then `lockAccounts([trader, maker])` in id order, then the position row; resolve and
void take the market, the positions in account order, then the accounts. A book keeps this. Every change of the book
(place, cancel, match, withdraw a level, resolve, void) takes `lockMarket` first, which already makes one writer per market. The
orders it will match are read under that lock; then `lockAccounts` takes the taker, every account whose order
matched, the maker and (where used) the treasury, in id order, before anything is credited; then the position rows,
ordered by (account, outcome). A sweep is capped at a fixed number of fills per order so the account set stays small.
Cancels also take `lockMarket` first. `lockPair` is unchanged: a pause stops placing and matching, and cancelling stays
allowed so escrow can be freed (a decision, open question 6). Resolve cancels every resting order before it pays;
void refunds escrow and reverses fills with the fee included.

## 5. Spread and fees

- **Size needed.** With a fee `δ` of the cash of each fill, the fee pot reaches `K` after volume `K/δ`. Turnover
  (volume divided by `K`) needed to repay a loss of a given share of `K` (computed):

  | Loss to repay | δ = 0.5% | 1% | 2% | 5% |
  | --- | --- | --- | --- | --- |
  | all of `K` (worst case) | 200× | 100× | 50× | 20× |
  | 58.5% (winner ends at 75%) | 117× | 58× | 29× | 12× |
  | 84.8% (winner ends at 90%) | 170× | 85× | 42× | 17× |

  A market that moves one way from 50% to 90% and resolves YES has a volume of `b·ln(5) = 232` for a loss of 84.8: the
  fee would have to be 36.5%. Repaying takes churn, many trades back and forth. Whether our markets have that is not
  known here. Step 1 of section 9 gives the query.

  The table is for a fee of a flat share of the cash. The fee decided in #408 has the form `f·min(p, 1−p)·shares`, which
  yields about 60% of `δ` on volume: the simulation (`npm run sim:book`, #421) needs about 297× `K` to repay all of `K`,
  not 200×. At realistic turnover (2× to 20× `K`) the pot repays 1.3% to 10.6% of a loss, so the fee is not funding.
  What it does is make a wash cycle cost something (0.49% of its volume at 50%).
- **Who pays, who gets it.** Charge the taker of each fill, proportional to the cash of the fill, with no minimum per
  order (a minimum would make a split order cost more; the LMSR's path independence says it should not). The pot sits in
  the maker account. At resolution: the creator's realised loss `max(0, K − what comes back)` is refunded first, the rest goes
  to the treasury (which #195 says is short). The creator can never gain from its own fees: the refund is at most
  the loss and at most the fees paid in, so washing against itself ends at or below zero. In one formula (decided in #408): the creator receives
  `min(K, remainder + pot)` from the maker side, and the excess goes to the treasury, except a share `s` of it (a setting,
  default 0, at most 50%) that goes to the creator on top, to reward markets that trade.
- **Fee form.** Two options. (A) `δ` of the cash. (B) `f · min(a, 1−a) · shares`, with `a` the fill's average price.
  (B) is what Polymarket's exchange documents ("`baseRate * min(price, 1-price) * outcomeShareCount`", symmetric across
  complementary outcomes [12]); Kalshi is reported to use `0.07·C·P·(1−P)`, symmetric too (not verified). (B) equals
  `f` of the cash when `a ≤ 0.5` and less above. Suggested: (B), because it makes the two ways of closing a position cost
  the same (section 6).
- **Wash trades.** `participants.ts` and `trending.ts` say a trade and its reverse are free today. With `δ`, a round
  trip of volume `V` costs `δ·V` (50 units bought and sold back at 0.5% lost 0.50 on 100 of volume, computed). It
  does not stop volume games: a 1,000-credit grant can churn 200,000 of volume at 0.5%. Counting accounts, not
  trades, stays right.
- **Void.** `planVoid` refunds `sum(orders.cost_micro)` per account. With a fee the stake is cost plus fee; add
  `orders.fee_micro` and refund both from the pot, then the maker, so the fee never survives a void.
- **No arbitrage.** The LMSR has none because YES + NO prices sum to 1 and a pair costs exactly 1. With a fee a pair
  costs `(1+δ)·1` to buy and gives `(1−δ)·1` when sold, and redeeming gives exactly 1, so no cycle profits. A trader who
  thinks the price is off by less than `δ` does not trade: a no-trade band, not an arbitrage. The shown price stays
  the curve's (mid), not the ask.
- **Other ways to repay.** A creator fee on payouts at settlement, set by the creator (Augur [10]). A fee on volume part of
  which grows `b` (Othman, Proebsting's idea [5]); it breaks invariant 4, so not now. A treasury-funded subsidy
  instead of a creator's (the treasury is where grants come from, so this is a policy choice).

## 6. Closing opposing positions inside the maker (#218)

The owner's rule: no operation moves money or positions around the maker.

### 6.1 What venues do

| Venue | Automatic or explicit | At exactly 1 per pair? | Fee | Counterparty and collateral |
| --- | --- | --- | --- | --- |
| Gnosis Conditional Tokens [11] | Explicit: `splitPosition` / `mergePositions` | Yes, 1:1 | None in the code | The contract itself: split pulls collateral and mints, merge burns and returns it, so collateral equals complete sets outstanding by construction. |
| Polymarket exchange [12] | Inside matching: a "mint match" crosses two buys of complementary tokens and mints a set; a "merge match" crosses two sells and merges it; the underlying Conditional Tokens contract also lets a holder split and merge directly [11] | Yes ("1 outcome token and 1 of its complement can always be merged into 1 unit of collateral") | On trades, symmetric, in the output asset; none described for merge | The complementary order is the counterparty; the exchange mints or merges. |
| Augur [10] | Matching creates and closes complete sets; a holder can also "settle with the market" | Yes, 1 unit (minus fees) | Creator fee and reporting fee, proportional to the amount paid out, "the only time Augur levies fees" | The market contract; 1 unit escrowed per complete set. |
| Manifold [15] | A holder gives 10 YES and 10 NO and gets M$10 ("Binary Markets and N/A" post); whether it runs after every bet is not stated in what was opened (a market discussion reported redemption bets; not verified) | Yes, 1:1 | None described | The pool; the post says redemption is clawed back on an N/A resolution. |
| Kalshi | Not verified (reported: both sides can be held, offsetting positions net) | not verified | not verified | not verified |
| PredictIt | Not verified (reported: one cannot hold both sides of one contract) | not verified | not verified | not verified |

So the venues opened agree on one thing: a pair is worth exactly 1 and merging it is exact; fees sit on trades (Polymarket)
or on payouts (Augur), never as a price on the pair. The three that opened differ in whether the user or the engine does it.

### 6.2 Checks for our engine

- **(a) Exact and invariant-safe.** `C(q − t·(1,1)) = C(q) − t` (the pair identity), so a redeem of `t` pairs lowers `q` by
  `(1,1)·t`, lowers the maker's balance by exactly `t`, leaves `d` and so the price unchanged, and the maker's balance stays at or
  above `C(q)` (its balance is the sum of rounded costs, never below the real `C`). Invariants 3 and 4 hold. A test in
  #218 already plans this; it is right.
- **(b) With a spread.** Selling `Δ` YES at average price `a` pays `(1−δ)·R_y`, with `R_y = Δ·a`. Buying `Δ` NO and
  redeeming pays `Δ − (1+δ)·R_n`, with `R_n = Δ − R_y`. The second minus the first is `δ·Δ·(2a − 1)` (computed: sell 20 YES from
  `q = (60, 10)`, `a = 0.569`, `δ = 0.5%`: 11.3201 against 11.3338). Against the fee-free value `R_y`, route one loses `δ·R_y` and route two loses `δ·R_n`; a trader picks the cheaper, so
  the loss is `δ·min(R_y, R_n)`, never negative. Nothing is taken from the maker: its balance is `C(q')` after either route and
  the pot gets the fee of the route chosen. It is not a loophole. But with form (A) the fee income, as a share of the
  closing sale's notional, is `δ·min(a, 1−a)/a` for anyone who can pick the cheap route: small near the extremes. With form (B) the two routes
  cost the same to the micro-unit (computed: both 0.04905 on the same trade at `f = 1%`). Keep the maker whole by the rule:
  redeem exact and fee-free, fee only on the trade's own cash leg, and never a redeem that pays more than 1 or less than 1.
- **(c) With a book.** A redeem must update: the account's two position rows (both −t, taken from shares not locked by
  its resting orders), `outcomes.shares_micro` (both −t), a `redeem` ledger pair (maker −t, account +t). It must not
  touch: the levels' fill state (it depends on `d`, which is unchanged), the book's reserve (also depends on `d`),
  resting orders and escrow, the fee pot. Open interest (shares of one side minus `d`) falls by `t`. Test: property test
  that a redeem leaves `d`, every level, every resting order and the total of balances + escrow + cash + pot unchanged.
- **Rule for #218, one sentence.** When a fill leaves an account holding free YES and NO, redeem `min(YES, NO)` pairs in
  the same transaction at exactly 1 credit per pair, with no fee and no effect on the price, `d` or any resting order,
  and charge the fee only on the cash leg of the trade itself.

## 7. What an order book loses

What this code reads from the maker today: `orders.price_before/price_after` per fill (price history, sparklines, day
change on cards, `GET /markets/{id}/history`), `markets.headline` (sort), `forecast.ts` (isotonic fit of the YES prices
of a problem's markets and `𝔼`, with equal weights "since the collateral is fixed"), `markMicro` (`shares × price`),
`saleValueMicro` (`costToTrade` on the curve), `quote` (`costToTrade` for any size), `trending.ts` (net share changes,
independent of price).

| Feature | LMSR gives | Thin or one-sided book | Venues | What keeps it |
| --- | --- | --- | --- | --- |
| A YES price at every due date | Always defined, strictly inside (0,1) | No bid or no ask: no mid; wide spread: mid is noise; neighbouring dates cross more often, and `𝔼` moves with the noise | Polymarket shows the mid, the last trade when the spread is over $0.10, and 0.5 for a book that never traded [13] | A reference-price rule stored in `price_after` and `headline` (mid if spread ≤ cutoff, else last trade, else last known, with a stale flag); weights in the isotonic fit by depth, not equal |
| Cards, sparklines, day change | Price after every fill | Fills happen at the book's price; gaps in time | as above | Keep writing `price_after` for every fill from the reference rule, so history code does not change |
| Mark and sale value | `markMicro` from the price; `saleValueMicro` from the curve | A sale value can fall to a fraction of the mark, or 0 with no bids | not opened | Invariant 6 already separates them; compute the sale value by walking the bids |
| Instant fill at any size, quote by formula | Any size, cost by closed form, agents can compute it | Partial fills; cost is a walk of the book, not a formula | Polymarket: market orders are limit orders priced to fill, unfilled amount cancelled [13] | Keep `quote` and `maxCostMicro`; return the filled shares; keep the maker's book behind real orders as the deep side |
| A subsidy that pays the first informed trader, including a prover | Up to `b·KL(π‖p)`: 53 units for a 90% belief from 50% at `K = 100` | With no seller at a sane price a prover cannot buy; the reward ("buy YES, then submit" on the About page) disappears | not applicable | Do not withdraw ask levels below the believed price until real sellers exist; this is a product decision (question 3) |
| Bounded loss | `b·ln 2` | Real orders are fully escrowed, so no new loss | Augur escrows the value at risk [10] | One reserve for the book (3.4) |
| No arbitrage / complete-set identity | `p_yes + p_no = 1` exactly | YES and NO books can disagree | Polymarket matches complementary orders into one book via mint and merge [12] | One YES book, NO derived from it; pair redeem exact (section 6) |
| Path independence | Cost depends on the end state | Price depends on who came first | Expected for any book | Keep the book part path independent (3.2); per-fill proportional fees only |

**Mitigations to weigh.**
- *Keep the tails, withdraw the middle first.* Asks from 90% up and bids to 10% need a reserve of 13.75 (computed) on a flat
  position, of 100. They keep a quote at any size and cap how far one big order can push the price. They do not supply
  a price: with no real orders the best bid is 10% and the best ask 90%, whose mid is 50% and means nothing, so the
  reference rule falls back to the last trade. The tails are a safety net, not price discovery.
- *Reference price rule,* as in the table: mid when the spread is at most a cutoff (Polymarket uses $0.10), last
  trade otherwise, never an empty value.
- *Per-market switching only above a measured depth:* a level may be withdrawn only when real resting size within one
  tick of it is at least the level's size on both sides, for a stretch of time (hysteresis so it does not flip), and the
  tails never. Real orders can sit inside the spread of the maker's book, so they win by price priority without any switch; the
  maker's book is only hit by what they cannot fill.

### 7.1 Fading the book out and in, and back (reversible)

The collateral buys a target depth `b* = K / ln 2` (chosen at creation, #386). Real resting orders count toward it; the
maker supplies only the rest. All numbers below are computed for `K = 100`, `b = 144.27`, with a plain-node script.

- **Rule.** `b_maker = max(0, b* − b_real)`, where `b_real` is the real depth within a band around the mid, converted to
  the `b` that gives the same price move per share (`p(1−p)/b`). It is the minimum-subsidy way to keep the depth at or
  above `b*`: real depth costs the creator nothing and the subsidy grows with `b_maker` (water-filling).
- **Depths add.** The inf-convolution of LMSRs with `b1` and `b2` is the LMSR with `b1 + b2` (checked on 2,000 random
  positions, largest difference 1e-5). A fade changes one number; it is not a new curve.
- **Out, gradual and the whole side (owner, Dec 5).** Each side of the book (asks, bids) steps back on its own real
  depth within 10 ticks of the reference price, in steps of a quarter: the market maker quotes 100 / 75 / 50 / 25 / 0%
  of its unfilled levels on that side. Step `k` is reached when the side's `b_real` is at least `k/4` of `outPct`
  (125% of `b*`: 31 / 62 / 94 / 125%) and left when it falls below `k/4` of `inPct` (75%: 19 / 38 / 56 / 75%). At
  step `k` the maker pulls the unfilled levels whose lower whole percent is one of `k` in every 4 (every other one at
  step 2), so the quoted size near any price shrinks by a quarter a step and no level is cut. At full depth it pulls
  every unfilled level of the side, the tails too; an admin can keep the tails with a band (`bandTicks` below 99: only
  levels that near the price are pulled). Filled levels keep their bids (3.4): they are the maker's own inventory. The
  price stays continuous. The collateral stays locked until resolve: no refund on withdrawal, so a later fade-in needs
  no new money (this replaces the early refund in 3.4 and the first draft of step 10).
- **In, at the old state.** If real orders moved the price while the maker was out, the stale levels are taken by
  arbitrageurs until the maker's price meets the book's. The cost is `b·KL(p_book ‖ p_maker)`, the same formula as an
  informed trader's reward (7): book at 60 / 70 / 80 / 90% against a maker at 50% costs 2.9 / 11.9 / 27.8 / 53.1.
- **In, by re-anchoring.** A fresh layer at the reference price `p` with unspent reserve `R` has depth
  `b' = R / ln(1/min(p, 1−p))` and a worst-case loss of exactly `R` (the loss bound of an LMSR that starts at `p`;
  checked by brute force). With `R = K`, its price move per share against the original 50% market is 1.27 / 1.46 / 1.49 /
  1.20 / 0.82 / 0.26 times at 60 / 70 / 80 / 90 / 95 / 99%. After a long one-way move `R` is small (15.2 at 90% for a
  maker that took the whole move): a fresh layer then has about 5% of the depth, and re-entering at the old state is
  much cheaper. Which of the two to use is a threshold on `b·KL` against `R` (open: the value).
  **Off for now (Dec 5 review):** the reference price is the mid of the whole book, and with one side's quotes pulled a
  0.01-share order far away sets it. In a test a layer re-anchored at 74% in a market at 50% and sold NO at 27%. Until
  there is an anchor that costs something to move, the maker always comes back at the old state (`reanchor: false`).
- **Budget.** At all times: the worst-case exposure of everything the maker holds plus the reserve of the levels it
  has posted is at most `K`. Each re-anchor is sized from `R = K − exposure`, so the bound is by construction.
- **Timing.** Each step out waits for depth that has rested for a time `T` (a resting order can be cancelled, so only
  its persistence counts) and only on escrowed orders; each step in is taken at once when real depth drops (the same
  hysteresis, no hold: a cancel must not leave the market without quotes for `T`). With a switching cost `b·KL`, a
  band between the two thresholds is the usual optimal shape (not proved here). A re-anchor retires every pulled level
  of the older layers and is pulled at once to the step each side is at, so one comeback re-anchors at most once.
  The market maker always comes back (owner, Dec 5): with no room for a layer (`maxLayers`) or a layer too thin, it
  consolidates. What all layers hold is folded into at most two frozen layers that offer nothing (the YES sold and its
  cash, the NO sold and its cash; the cash rounded down once, in the maker's favour, by under a micro-unit), every
  unfilled level retires, and one fresh layer is anchored at the price with all of `K` that leaves. The worst loss of
  the frozen layers is at most what the layers they replace counted, so exposure plus posted reserve stays `≤ K`.
  `scripts/book-fade-sim.ts` (500 paths of 30 days, the mean of the populations with real depth): the gradual rule
  comes back from all pulled as often as the in-or-out one (0.9 times a path) in 5.6 quarter steps, spends 29.9% of
  `K` against 26.5% (it keeps more quotes up) and leaves the depth short of 80% of `b*` 12.1% of the time against 15.8%.
- **The maker cannot run out of liquidity by trading.** At resolve it keeps exactly `b·ln(1/p_w)`, `p_w` the final price
  of the winner: 100 / 41.5 / 15.2 / 1.45 / 0.14 at 50 / 75 / 90 / 99 / 99.9%, zero only in the limit. Its depth is `b`,
  fixed; it quotes any size both ways, and its cash `C(q)` covers buying back every share it sold (in the book every
  filled level is a bid). The fee pot is no help here: at the measured median volume it holds about 0.02.

## 8. Options for the way from the LMSR to an order book

| Option | Needs | Risks | Money invariants |
| --- | --- | --- | --- |
| A. Stay on the LMSR; add a fee and a creator-chosen `K` | Fee columns, pot, refund rule, #218; #386 | A fee repays little without churn (section 5); a large `K` risks the creator's credits | 3 and 4 hold (the pot is a separate store); 11 needs one sentence |
| B. Liquidity-sensitive LMSR (`b` grows with volume [5]) | New cost function and proofs | Breaks 4 and `p_yes + p_no = 1`; prices can sum above 1; new theory for a small market | 4 changes by design |
| C. Book, then limit orders, then withdrawal (this spec) | Sections 3, 4; the steps in 9 | A price hole after withdrawal; matcher complexity; more accounts locked per order | 2, 3, 4 restated (section 4); 11 with the fee sentence |
| D. Replace the maker by a book and outside market makers | Market makers and rewards [14] | Empty books; no prover reward; our players are few | Escrow only; no bounded subsidy at all |
| E. A fixed-product AMM (Omen, old Polymarket, Manifold) | New curve | Providers' loss not bounded in advance, they leave with the losing token [11][14] | Not compatible with 3 and 4 as written |

C is the only option that keeps the LMSR's guarantees while it is needed and stops needing them when it is not.

## 9. Recommended path, in small steps

Each step can be an issue; the test is the first thing written.

0. **#386 and the price-impact line (small, independent, now).** Collateral slider and a "Depth" block; a line before
   the order, "moves Yes from 50.0% to 53.3%". Tests: `b` follows from the chosen collateral; the creator pays exactly
   it; the minimum is the default; the total of balances unchanged; a table test of the impact formula against
   `costToTrade`. `forecast.ts` weights become proportional to `b` (equal today because `b` is equal).
1. **Measure.** Before choosing `δ`: `select slug, collateral_micro, volume_micro, order_count from markets where status
   = 'resolved'` and divide `volume_micro` by `collateral_micro` (turnover). The table in section 5 says what turnover each
   `δ` needs. No test; a decision input.
2. **#363 step 1: the money model and property tests.** Add the stores "resting orders" and "fee pot" now, with value
   0, so the later steps extend a test and do not start one. Test: after every operation, balances + stores = grants − sinks.
3. **#218: redeem pairs** by the rule in 6.2. Tests: cash after buying the opposite side and redeeming equals cash
   after selling (property over random `q`, `b`, sizes); `q`, price and balance + `C(q)` after a redeem.
4. **The fee.** `orders.fee_micro`, the pot in the maker account, the resolution refund, the void change.
   Tests: `F-219-fee-repays-loss-first`; total of balances unchanged; a round trip loses `δ·V`; splitting an order
   changes nothing (integer rounding aside); both ways of closing cost the same with form (B).
5. **`book.ts`, a pure module, plus the bridge as a property test.** On random trade sequences: cash equals the LMSR's at
   every level boundary, is at least it between, the reserve equals the brute-force worst case, the loss never exceeds `b·ln 2`,
   rounding is in the maker's favour, a round trip never profits, withdrawing an unfilled level never raises the worst
   case. No database, no engine change.
6. **Shadow mode.** For every real LMSR fill, also compute what the book would have charged and log both. Test: the
   book's cash is at least the LMSR's after each fill. No money moves.
7. **The book as the maker of a new market behind a flag** (the existing `markets.maker` value `'book'` of the maker
   interface #410, not a new `markets.mechanism` column). Levels stored as integers. Test: a
   twin market run with the same orders has the same balances at every level boundary.
8. **Limit orders:** a resting-orders table, escrow, price-time matching, cancel, the lock order of section 4, and a cap
   on fills per order. Tests: random sequences conserve the money model; the book is never crossed; with no user
   orders it equals step 7. Ideally after #363 step 2.
9. **Reference price and the history columns** (7), `forecast.ts` weights by depth.
10. **The reversible fade (7.1), last, and only once the book shows resting depth** (measure after 8 and 9): the band rule,
    unfilled levels only, no early refund, re-entry at the old state or by re-anchoring, tails stay. Tests: exposure plus
    posted reserve is at most `K` over random sequences with fades; depths add; the `b·KL` cost of a stale re-entry
    against brute force; a re-anchored layer's worst loss equals `R`; a faded market still resolves and voids with
    balances conserved.
11. **#363 step 2: one writer per market** (a Durable Object per market is the natural home of the matcher, since
    `lockMarket` already means one writer per market). Not a blocker for 1 to 7; it should come before step 8 gets busy.

Order of dependencies: #363-1 → (#218, fee) → book (5–7) → limit orders (8) → reference price (9) → reversible fade (10);
#363-2 helps from 8 on. #218 comes before the fee because with a spread, closing a pair by selling both sides pays it
twice (`δ·Δ` for a pair worth exactly `Δ`), and a book needs the redeem.

## 10. Price impact and the collateral shown

### 10.1 What the order form shows today

`TradeBox.tsx` shows the two prices on the side buttons and, once a quote arrives, the amount that wins and "avg x%" (cost
divided by shares). The `quote` route returns `priceBefore` and `priceAfter` (`QuoteJson`), but the form does not use them,
so the price impact is not shown. Collateral and `b` appear on the problem page only inside the hover card of each market
in the chart (`ProblemLive.tsx`, `MarketDetails`), and on the create page. The preview line needs no API change.

### 10.2 Formulas (computed, `K = 100`, `b = 144.27`)

Spending `S` on YES from price `p` gives `p' = 1 − (1−p)·e^{−S/b}` and `Δ = b·ln(1 + (e^{S/b} − 1)/p)` shares. Moving the price
from `p1` to `p2` costs `b·ln((1−p1)/(1−p2))`. One share moves it by `p(1−p)/b` (0.173 points at 50%, 0.062 at 10% or 90%).
Spending exactly `K` from 50% always gives 75%.

| Spend from 50% | YES after | Shares | Average price |
| --- | --- | --- | --- |
| 1 | 50.35% | 1.99 | 50.17% |
| 10 | 53.35% | 19.35 | 51.68% |
| 25 | 57.96% | 46.30 | 53.99% |
| 50 | 64.64% | 87.06 | 57.43% |
| 100 | 75.00% | 158.50 | 63.09% |
| 200 | 87.50% | 280.74 | 71.24% |
| 500 | 98.44% | 597.73 | 83.65% |

From other starting prices: 10 units from 10% reach 16.03%, from 25% 30.02%, from 75% 76.67%, from 90% 90.67%.
The hand numbers in #219 (10 units to about 53%, 100 units to 75%) are confirmed.

### 10.3 Collateral chosen by the creator (#386)

| Collateral `K` | `b` | One share at 50% | 10 units from 50% | 100 units from 50% | Cost of one point | `K/δ` at 0.5% |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | 144 | +0.173 pt | 53.35% | 75.00% | 2.91 | 20,000 |
| 300 | 433 | +0.058 pt | 51.14% | 60.31% | 8.74 | 60,000 |
| 1,000 | 1,443 | +0.017 pt | 50.35% | 53.35% | 29.15 | 200,000 |
| 10,000 | 14,427 | +0.0017 pt | 50.03% | 50.35% | 291.46 | 2,000,000 |

- **What the creator risks.** All of `K`, and gets back `K − loss`, with `loss = b·ln(2·p_win)`: 0.585·`K` if the winner ends
  at 75%, 0.848·`K` at 90%, 0.986·`K` at 99%. A new account holds 1,000, so `K = 1,000` can lose 848 of everything in the
  case #219 is built for (a prover buys and wins). The line shown beside the slider should say so with these numbers.
- **Limits.** Minimum: the default (100). Maximum, suggested: 500 at first (half the starting grant), raised later; the
  issue's "their balance and 10× the default" is 1,000 for everybody now. The slider should be logarithmic.
- **A larger `b` and the spread.** The volume `K/δ` grows with `K`. The percentage `δ` needed does not change when
  traders scale with `K` (the LMSR is scale invariant: `cost(kq, kb) = k·cost(q, b)`), but with 1,000-credit grants they cannot
  scale: pushing a 10,000 market by one point costs 291. At fixed trader budgets `δ` would have to grow in proportion to `K`.
  A larger `b` also pays a prover more (the subsidy is `b·KL`).
- **Two code facts for #386.** `pending_markets` has no collateral column (the issue says it stores one): a chosen amount
  needs a new column. `forecast.ts` assumes equal weights because `b` is the same; with a chosen `K` it must weight by `b`.
- **A per-order cap** is not suggested: the LMSR is path independent, so a trader splits the order and pays the same.
  What helps is the preview (above), a visible warning when one order moves the price more than, say, 5 points (suggested),
  and the existing `maxCostMicro` bound. A larger default is not suggested either: it raises every creator's risk.

## 11. Open questions

1. Is the subsidy permanent (the reason for the LMSR) or a bootstrap? Suggested: bootstrap, with the tails kept.
2. Fee form and size. Suggested: form (B), `f = 0.5%` to start, after the turnover query; treat it as a partial refund.
3. May real sellers replace the book's asks, given the prover's reward? Suggested: only when real ask size within a
   tick covers the level, and the tails stay.
4. Do fees repay the creator first, as #219 says? Suggested: yes, up to the realised loss; amend invariant 11's wording.
5. Fees on real-against-real fills? Suggested: yes, paid by the taker, so a wash between two own accounts costs money.
6. Cancel while paused? Suggested: allowed.
7. Maximum collateral. Suggested: 500, a log slider, the risk line.
8. Negation markets (#196): a pair of markets on a statement and its negation could share one book and one reserve.
   Left out here; to decide before step 7.
9. Is a spec like this in this public repository right, given the rule that planning notes go to the private notes repo?
   It has no security finding in it; the place is the owner's call.

## 12. Sources and how the numbers were made

Opened (title, authors, year, URL):
[1] R. Hanson, "Logarithmic Market Scoring Rules for Modular Combinatorial Information Aggregation", draft January 2002 (J. Prediction Markets 1(1), 2007; not opened), https://mason.gmu.edu/~rhanson/mktscore.pdf
[2] R. Hanson, "Combinatorial Information Market Design", Information Systems Frontiers 5(1), 2003, https://mason.gmu.edu/~rhanson/combobet.pdf
[3] Y. Chen, D. Pennock, "A Utility Framework for Bounded-Loss Market Makers", UAI 2007, https://arxiv.org/abs/1206.5252
[4] J. Abernethy, Y. Chen, J. Wortman Vaughan, "Efficient Market Making via Convex Optimization, and a Connection to Online Learning", ACM TEAC 1(2), 2013 (abstract page only), https://www.microsoft.com/en-us/research/publication/efficient-market-making-via-convex-optimization-and-a-connection-to-online-learning/
[5] A. Othman, D. Pennock, D. Reeves, T. Sandholm, "A Practical Liquidity-Sensitive Automated Market Maker", ACM TEAC 1(3), 2013 (EC 2010), https://www.cs.cmu.edu/~sandholm/liquidity-sensitive%20automated%20market%20maker.teac.pdf
[6] A. Brahma, S. Das, M. Magdon-Ismail, "Comparing Prediction Market Structures, With an Application to Market Making", 2010 (abstract page), https://arxiv.org/abs/1009.1446
[7] F. Klingert, M. Meyer, "Comparing Prediction Market Mechanisms: An Experiment-Based and Micro Validated Multi-Agent Simulation", JASSS 21(1), 7, 2018, https://www.jasss.org/21/1/7.html
[8] H. Adams, N. Zinsmeister, M. Salem, R. Keefer, D. Robinson, "Uniswap v3 Core", 2021, https://app.uniswap.org/whitepaper-v3.pdf
[9] A. Bhaskara, R. Frongillo, E. Lindgren, M. Papireddygari, "A General Theory of Liquidity Provisioning for Prediction Markets", arXiv 2311.08725 (first 100,000 of 219,000 characters read), https://arxiv.org/html/2311.08725
[10] J. Peterson, J. Krug, M. Zoltu, A. Williams, S. Alexander, "Augur: a decentralized oracle and prediction market platform", arXiv 1501.01042, https://arxiv.org/abs/1501.01042
[11] Gnosis, `ConditionalTokens.sol` https://github.com/gnosis/conditional-tokens-contracts/blob/master/contracts/ConditionalTokens.sol and `FixedProductMarketMaker.sol` https://github.com/gnosis/conditional-tokens-market-makers/blob/master/contracts/FixedProductMarketMaker.sol
[12] Polymarket, "CTF Exchange overview", https://github.com/Polymarket/ctf-exchange/blob/main/docs/Overview.md
[13] Polymarket documentation, "Prices & Orderbook" and "Orderbook", read through a translation mirror because docs.polymarket.com refused connections from this machine, https://docs-polymarket-com.translate.goog/concepts/prices-orderbook (the 0.5 placeholder is on the Orderbook page)
[14] P. Singh, "Market Making Mechanisms and Liquidity Dynamics in Blockchain-Based Prediction Markets", Master's thesis, TU Munich, 2025, https://www.cs.cit.tum.de/fileadmin/w00cfj/sebis/_my_direct_uploads/20250903_Parshant_MA_Thesis.pdf
[15] Manifold, FAQ https://docs.manifold.markets/faq; API https://docs.manifold.markets/api; "Binary Markets and N/A" https://manifold.markets/post/binary-markets-and-na; market "Will Manifold implement Uniswap v3 for liquidity injection?" https://manifold.markets/Austin/will-manifold-implement-uniswap-v3

Not verified (could not be opened): Kalshi's fee schedule and netting rules; PredictIt's rules; Neugebauer and Xu, SSRN
4644445; "The Relative Accuracy of LMSR and CDA Prediction Markets" (Harvard); Hanson's 2007 journal version; the body of [4];
Pennock's dynamic pari-mutuel market (a no-loss alternative) was not looked at.

Numbers: closed forms from `platform/src/lib/lmsr.ts`, evaluated by a plain-node script (not committed) that transcribes
`cost`, `prices` and `sharesForCost`, checks `sharesForCost` against the cost function, the closed form `1 − (1−p)e^{−S/b}`, the
book lemma over 2,000 random sequences, the reserve formula against a sum over levels, and the two closing routes. Step 5
of section 9 turns the book checks into a test in the repository.
