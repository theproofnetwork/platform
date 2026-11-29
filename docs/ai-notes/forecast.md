# What a problem's markets say together, and how a belief becomes bets (issue #77)

The issue's open point (comment on #77): *given markets and a belief (a probability density), what is the ideal set of bets? And given a set of bets, which density do they represent?* This note answers it for our markets. It is implemented in `platform/src/lib/forecast.ts` (the model) and `platform/src/lib/staging.ts` (the trading widget), tested in `platform/tests/unit/forecast.test.ts` (`I77-AC3`, `I77-AC4`) and `platform/tests/unit/staging.test.ts` (`I77-AC6`).

## Symbols

- `T`: the time a proof of the problem is accepted; `T = ∞` if never.
- `F(t) = P(T ≤ t)`: its distribution function. `F` is non-decreasing, and `F(now) = 0` while a market is open (no proof yet).
- Market `i` (`i = 1…n`): a binary LMSR market due at `tᵢ`, `t₁ ≤ … ≤ tₙ`, with liquidity `b` (the same for every market: fixed collateral, architecture.md) and YES price `pᵢ ∈ (0, 1)`.
- `logit x = ln(x / (1 − x))`, `σ(y) = 1 / (1 + e^{−y})`.

## 1. Markets → a distribution

Market `i` pays YES iff `T ≤ tᵢ`, so its price estimates `F(tᵢ)`.

1. **Monotone fit.** Separately traded prices need not rise with `tᵢ`. The fit `F̂` is the least-squares non-decreasing sequence closest to `p` (isotonic regression, pool adjacent violators), clamped to `[0, 1]`. The weights are equal because every market has the same `b`.
2. **Interpolation.** `F` is linear between `t₀ = now` (value 0) and the due dates. So the density is constant on each `(tᵢ₋₁, tᵢ]` and carries the mass `mᵢ = F̂ᵢ − F̂ᵢ₋₁ ≥ 0`. Beyond `tₙ` the markets say nothing, except that `P(T > tₙ) = 1 − F̂ₙ`.
3. **𝔼, the expected solve date** shown on the challenge card and the Prediction tab, is the expectation of `T` given a solve by the last due date:
   `𝔼 = E[T | T ≤ tₙ] = Σᵢ mᵢ · (tᵢ₋₁ + tᵢ)/2 / F̂ₙ`, defined iff `F̂ₙ > 0`.
   The unconditional mean is infinite whenever `F̂ₙ < 1`, so the conditional one is the only finite summary. The caption states the condition ("Expected date among solves by …; x % say not solved by then").
4. **The change of 𝔼** on a card is `𝔼(now) − 𝔼(prices a day ago, from a day ago)`, in whole days. Later is ▼ red, earlier ▲ green: a later 𝔼 means the prices sank (the user, 2026-11-28).

The prediction plot draws the raw prices as dots and `F̂` as the line, so a market priced above a later one appears as a dot off the line.

## 2. A belief → the ideal bets

Say a trader believes `πᵢ = P(T ≤ tᵢ)`, i.e. `πᵢ` is their own `F(tᵢ)`. In an LMSR binary market, buying `Δ` YES shares at YES price `p` costs `C(Δ) = b · ln(1 − p + p·e^{Δ/b})` and moves the price to `q = σ(logit p + Δ/b)` (`lib/lmsr.ts`).

- A YES share bought at price `x` gains `πᵢ − x` in expectation, so a risk-neutral trader keeps buying while `x < πᵢ` and stops at `x = πᵢ`. **The ideal bet moves each market's price exactly to the belief.**
- To move the price from `p` to `q`:
  - if `q > p`: buy `Δ = b·(logit q − logit p)` YES, for `b·ln((1 − p)/(1 − q))`;
  - if `q < p`: buy `Δ = b·(logit p − logit q)` NO, for `b·ln(p/q)`.
- The expected gain of that bet is `b · KL(Bern(π) ‖ Bern(p))` (relative entropy), which is ≥ 0 and is 0 only at `π = p`.
- The markets are separate, so this holds market by market. A belief only needs to be coherent (`π` non-decreasing in `tᵢ`) to be a distribution. The widget stages an incoherent one anyway but says it is a bet against yourself (`incoherent`).
- **Not modelled:** a budget. Under a budget the risk-neutral optimum is a corner solution (all money into the market with the best gain per \$), and a risk-averse (Kelly) trader bets less. The widget shows the totals and lets the trader edit the amounts.

Check against the mockup: "+300 \$ YES at 31 % → 55 %" means `b = 300 / ln(0.69/0.45) ≈ 702`, and it pays `Δ = b·(logit 0.55 − logit 0.31) ≈ 702 \$` (the mockup says 690, a rounded sketch value).

## 3. Bets → the belief they represent

Spending `c` on YES moves YES to `q = 1 − (1 − p)·e^{−c/b}`. Spending `c` on NO moves it to `q = p·e^{−c/b}`. A sale is a negative `c` (proceeds), valid while `q` stays in `(0, 1)`. **The belief a set of bets represents is the prices they leave behind**, one per due date, and with §1 the distribution and 𝔼 those prices imply. The widget draws it as the solid "your belief" line against the dashed "market" line.

## Where it is used

| Place | Uses |
|---|---|
| Challenge card (home page, Related) | 𝔼, its change in a day, the prediction plot |
| Problem page, Prediction tab | the plot with axes; 𝔼; `1 − F̂ₙ` |
| Trading widget | §2 when dragging a dot, §3 when typing an amount |
| `GET /api/v1/problems/{id}/forecast` | §1 for agents: prices, the fit, 𝔼 now and a day ago |
