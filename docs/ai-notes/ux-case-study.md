# UX case study: Polymarket, Kalshi and Manifold (issue #29)

Written 2026-11-28. Every outside source was looked at on 2026-11-28. Sources are cited in square brackets, such as [P3] or [M7], and listed with their URLs at the end. Our own product is cited as [Q…]: `main` at `03f3665` and the UI overhaul in PR #78 (branch `ui-overhaul` at `e7f6196`).

## Summary

- **Trust.** All three sites put the resolution rules on the market page, next to the trade ticket. Ours are the most trustworthy of the four, because a machine checks the proof. Yet our rule ("Resolves YES if a submission made by the due date passes the verifier…") is shown only inside the "Contract" dialog [Q2]. Putting it on the page is the cheapest large gain.
- **Trading.** Every site prices a trade before it is placed. They show the amount you pay, what you get if you win ("To win" on Polymarket and Manifold, "max payout" on Kalshi) and, on Manifold, the new probability. Our trade box on `main` already does this well [Q1]. The PR #78 trading widget replaces it with a drag-to-belief plot and signed amounts (+ buys, − sells) [Q6]. The payout line is still there, but it is smaller and has no return in percent. For the newcomer we target (a mathematician new to trading), the plain path should stay the default.
- **Grouping by due date.** Both Polymarket and Kalshi model our case directly. One question ("… by …?") holds several cumulative "by date" markets. Each row has its own price, the rows are listed in date order, and expired dates fold away [P3][K10]. Manifold instead has a date market whose buckets sum to 100 % and which reports an expected date [M13]. PR #78 does something similar with "Solved by …?" and 𝔼 [Q7]. Our cards show 𝔼 without the share of traders who expect no proof at all, which can mislead.
- **Discovery.** Manifold already has nearly every sort proposed in #28: "Mid %" (uncertain), "High %", "Low %", "Just resolved" and "Daily change" [M16]. Its "Moving today" and "Just created" shelves are a tested answer to #76 ("trending") that trading back and forth cannot inflate much [M15].
- **What to reject.** Streaks, quests, leagues, paid boosts and holding rewards are designed for time on site and volume. The issue rules those out as reasons on their own.

The ranked recommendations are at the end.

## Method and its limits

- **No accounts.** As the task asked, no account was made anywhere. Everything comes from logged-out pages, public docs, open-source code and third-party walkthroughs. That means no sign-up, no trade and no week of notification emails, so section 4 (retention) relies on docs and code.
- **Polymarket:** polymarket.com, its docs and its help centre refused connections from this network. Its own pages were read as Internet Archive snapshots from 2026-11-03 to 2026-11-28. Its help centre was read through the intercom.help mirror. The trade ticket and the comments render in the browser, so their labels come from the UI string catalog embedded in the home page, not from a rendered screen [P1]. Where a label appears there, we know it exists, but not exactly where it sits.
- **Kalshi:** every Kalshi host refused connections, and the archive could not be read for it. Kalshi's own help, docs and Pro pages were seen only as search-engine excerpts (marked "excerpt" in the sources). Third-party reviews from 2026 fill the gaps. **The Kalshi findings are the weakest evidence in this report.** Anything we act on should be checked again from a network that reaches kalshi.com.
- **Manifold:** its market pages render on the server and were read directly. Where they render in the browser, I read its open-source code (`manifoldmarkets/manifold`, `main` branch) and its public API. Code on `main` may differ slightly from what is deployed.
- **Screenshots:** none of the three sites could be captured, because no browser was used and two sites were unreachable. The issue asks for dated screenshots. That remains to be done by someone with access, ideally on desktop and mobile.
- **Correction to the issue:** Manifold is not priced like ours. Its API reports `cpmm-1` (a constant-product market maker) for yes/no markets and `cpmm-multi-1` for multiple-choice and date markets [M29]. It is still the closest to us: play money, automated market maker and user-created markets.

Evidence marks used in the tables: **seen** means the site's own page or snapshot; **code** means its source code or API; **excerpt** means the site's own page as quoted by a search engine; **review** means a third-party article.

## 1. How a market is shown

| | Polymarket | Kalshi | Manifold | qedmarket (main / PR #78) |
|---|---|---|---|---|
| Headline price | Probability in % on rows and cards; buy buttons show cents with one decimal ("Buy Yes 15.9¢"); "<1%" for tiny values [P1][P2]. The price shown is the midpoint of bid and ask, or the last trade if the spread is over 10¢ [P5]. | Cents from 1¢ to 99¢, read as % chance; a winning contract pays $1 [KS5]. Rows of an event show each option's price, such as "Yes @ $0.68" [KS3]. | A big "13%" with "chance" under it [M1]. | `main`: YES/NO buttons with %, such as "YES 46%" [Q1]. PR #78: "Solved by …?" rows of date, volume and % [Q7]. |
| Chart | Ranges 1H, 6H, 1D, 1W, 1M, ALL. "Show on chart" per outcome, "Both Outcomes" toggle [P1][P2]. | 1H/1D/1W/All per a review [KS2]. How several outcomes are overlaid: not found. | 1H, 6H, 1D, 1W, 1M, ALL [M1]. | PR #78: one line per due date, labelled with its latest price, axis fixed at 0, 0.5, 1, a trade or time scale and a zoom brush [Q7]. |
| Volume and activity | "$243,117 Vol." in the header; per row on multi-outcome events [P2][P3]. | Volume and open interest are published per contract [K4]; a review says volume "can take digging" on mobile [KS4]. | Three unlabelled numbers under the title (traders · liquidity · volume, e.g. "171 · Ṁ1k · Ṁ110k"), each with a tooltip [M1][M2]. | Volume per due date in "Solved by …?"; follower and trader counts in the header [Q7]. |
| Dates | "End Date" and "Market Opened" in a stats block, with the note "This is estimated end date. See rules below…" [P1][P3]. | "Timeline and Payout" section: open, close and expected payout dates [K3]. A market that stays open is "not an indication that payout criteria have not been met" [K4]. | "Closes Mar 3" or "Closed", then "resolved Jul 1" [M2]. | `main`: due dates as a countdown, red in the last day [Q8]. PR #78: dates as "29.11.26" in the list [Q7]. |
| Rules | A "Rules" box in prose under the chart, with "Show more", "Resolution Source" and a "Resolver" address [P1][P3]. The docs warn: "The market title describes the question, but the rules define how it resolves" [P4]. | A "Rules Summary" (what is measured, timeline, source), then "View full rules", then "Additional Details" for clarifications [K1][K2]. | The creator's own description; clarifications from comments are applied to it after an hour unless the creator dismisses them [M3]. | The general rule is in the home page's abstract. The specific rule is only in the "Contract" dialog behind a small link under the trade box [Q2]. The description is marked "untrusted", and the Lean statement is shown with "view full source" [Q7]. |

**What carries over.** All three put the rules on the page, in words, near the price. Kalshi splits them into a short summary and the full text. Our rule is short enough to show whole, and it can be generated from the same fields as the contract dialog, so the two can never disagree. Polymarket's line "the title describes the question, but the rules define how it resolves" [P4] fits us even better. The Lean statement, not the title or the description, is what gets checked. PR #78 already says this through the "untrusted" mark and "User content — read the full source first" [Q6].

## 2. Trading for a newcomer

| | Polymarket | Kalshi | Manifold | qedmarket (main / PR #78) |
|---|---|---|---|---|
| Choosing a side | "Buy" / "Sell" tabs, "Yes" / "No" buttons, "Market" / "Limit" [P1]. | Buy/Sell, Yes/No; "Quick order" buys at the best price [K6][K9]. | "Quick | Limit" toggle, YES / NO buttons [M7]. | `main`: YES/NO with their prices [Q1]. PR #78: drag a market's dot to your belief, or a Yes/No switch with a signed amount ("+ buys, − sells") [Q6]. |
| Amount | Dollars for a market buy, shares for a sell [P10]; "Max" button [P1]. | Dollars or contracts; the default was not found [K6]. | "Bet amount" in Ṁ, default Ṁ50 (Ṁ10 on thin markets). Quick buttons scale with your wealth: a new user with Ṁ1,000 sees −10 / +10 / +50 [M7][M8]. | `main`: "stake ___ \$", "out of 997.54 \$ balance" [Q1]. PR #78: an amount box with placeholder "+0" [Q6]. |
| Preview before placing | "To win" on buys, "You'll receive" on sells [P1]. An average-price line in the ticket was not found. | Cost, implied probability, fees and max payout; an average price on split fills [K6][K7][KS1]. Kalshi warns that the fillable price "can differ from the headline percentage" [K7]. | "New probability ↑ X%" and "To win Ṁ…" with a green "+r%" return. Editing the "To win" figure works the stake out backwards [M7]. | `main`: "Payout if YES 123.45 \$ (+147 %)" and "Price 46 % → 52 %" [Q1]. PR #78: "46 % → 52 % · pays 123 \$ if solved by then", in small grey text [Q6]. |
| Confirmation | None for normal orders: one click on "Trade", then a toast "Buy Yes: N shares @ 15.9¢". "Major Price Slippage" warning on large orders [P1]. | "Review" → "Submit" → "Done"; one-tap trading exists but is off by default [K9][KS1]. | None, except two warnings: a bet over half your balance ("You might not want to spend X% of your balance on a single trade") and a bet that moves the market more than 30 points [M7]. | None. `main`'s button says what happens: "Stake 50 \$ on YES @ by 5 Dec 2026", with "Refused if the price moves against you before it fills" [Q1]. PR #78: "Bet", with a total; several staged trades go at once [Q6]. |
| Selling | "Sell" tab, "Cash out", "Merge shares" [P1][P11]. | "Sell" tab, "Cash Out" in the portfolio; "Current value" is an estimate after fees [K8]. | "Sell position" with sale value, profit and the new probability; button "Sell N shares" [M10]. | `main`: a sell dialog. PR #78: a negative amount [Q6]. |
| Signed out | Browse everything; trading needs an account [P1]. | Search, prices and rules need no account [K21]. | "Bet YES" works, the button reads "Sign up to bet", and after sign-up the same bet ticket reopens [M7]. | "Sign in to trade" / "Sign in to bet", which returns to the page [Q5] but drops the stake that was typed. |

**What carries over.**

- The preview that every site shows is the one `main` already has. It covers what you pay, what you win, and how the price moves. Manifold adds the return in percent and lets you type the payout instead of the stake. That is a nice touch for people who think "I want to win 100".
- None of the three asks for a confirmation on ordinary trades. Manifold instead warns only when a trade is unusually large for you or for the market. That is a better fit for play money than a review screen on every trade.
- No site asks newcomers to express a belief by dragging a curve. PR #78's widget is a real idea for several due dates at once, and it already warns when a belief falls with a later date. But it puts a new concept between a newcomer and their first trade, and the signed amount ("−20" to sell) has no precedent on these sites. Every one of them uses a Buy/Sell choice.
- Manifold reopens the bet after sign-up [M7]. Of everything here, that most shortens the time to a first trade for a visitor who arrives logged out.

## 3. Many related markets: one question, several dates or outcomes

This is where we have the most trouble. A problem has several markets, one per due date. Each asks "proved by date d?". A proof that passes resolves every open market on that problem YES at once.

| | Polymarket | Kalshi | Manifold | qedmarket |
|---|---|---|---|---|
| Model | An event holds one or more yes/no markets. If exactly one can resolve yes, they form a "negative-risk" group [P8][P9]. | Series → event → market. The event's `mutually_exclusive` flag says whether only one market can resolve yes [K10]. | A date market (at most 12 answers) whose answers are either buckets that sum to 100 % ("2025 Q3", "2026 Q4", "2029 or later or not at all") or independent thresholds. It reports an expected date as the probability-weighted midpoint [M13][M5]. | A problem with several independent markets, each priced by its own LMSR. A proof counts for all of them [Q8]. |
| Our exact case ("by date") | "Marco Rubio out as Secretary of State by...?": `negRisk:false`, rows in ascending date order (15 Nov 1 %, 30 Nov 4 %, 31 Dec 11 %, 31 Mar 2027 25 %). Each row has its own volume and Buy Yes/No buttons. Past dates fold under "View resolved" [P3]. | "Before" ladders ("Before Sep 18 / Before Oct 1 / Before Nov 1"), each row priced separately [KS6]. | Usually a date market with buckets, or a multiple-choice question with dated answers [M13][M33]. | `main`: the home list shows one row per question with "N due dates"; the market page lists every due date and draws one line per date [Q8]. PR #78: "Solved by …?" lists date, volume and % per market; the Prediction tab draws the curve and 𝔼, "Expected date among solves by 27 Jan 2027: 17 Dec 2026; 6% say not solved by then" [Q7]. |
| On a card | The top two dates with their % ("December 31, 2027 32% / June 30, 2027 25%") [P1]. | One row per option with its price [KS3]. | The leading answer [M15]. | PR #78: 𝔼 ("𝔼 18 Aug 2027"), its change over a day ("▲ 23d") and volume, with no word about how many expect no proof at all [Q7]. |
| Incoherent prices (a later date cheaper) | Not prevented; the rows are separate markets [P3]. | Not prevented for non-exclusive ladders [K10]. | Not possible in a bucket market, because the answers sum to 100 % [M13]. | Possible, because each market is separate. PR #78 warns when *your* belief falls with a later date [Q6], not when the market's prices do. |

**What carries over.**

- **The rows.** The Polymarket "by...?" event is our model almost exactly. Its rows can be copied as they are: date order, a price and volume per row, Buy Yes/No per row, and past dates folded away. PR #78's "Solved by …?" list is already close. What it lacks:
  - Past and resolved due dates folded away.
  - A Buy button on each row.
  - A status on rows that are past due but still waiting for a verdict (see section 7 and #36).
- **The card.** Polymarket's two-dates-and-prices format says more to a newcomer than 𝔼 alone. "17 % by 29 Nov, 94 % by 27 Jan" can be read without knowing what an expectation is. 𝔼 is a conditional expectation (among solves by the last date), so it hides the case of no proof at all. That is often the likeliest case for an open problem. If 𝔼 stays on cards, it should come with its "x % say not solved by then".
- **Buckets.** Manifold's sum-to-100 % date market would remove incoherent prices, but it is a different contract. It would pay out on "solved in this window", not "solved by this date". That breaks the simple rule "a proof resolves every open market YES". Reject for now.

## 4. Discovery: trending, categories, search

| | Polymarket | Kalshi | Manifold | qedmarket |
|---|---|---|---|---|
| First thing a visitor sees | "Trending, Breaking, New", then topic tabs; a "Featured markets" carousel with a news-headline ticker; then "All markets", sorted by 24 hr volume by default [P1]. | "Trending" by default, with a row of categories [KS3]. | Logged out, "/" is the browse page; logged in, a home with a daily stats row [M17]. Browse has lenses "For you" (signed in only), "Best", "Hot" and "New", and shelves: "Moving today" (yes/no markets between 3 % and 97 % that moved at least 5 points), "Closing soon" (with a minimum number of traders) and "Just created" (newest 5) [M15]. | `main`: wordmark, abstract, search, tags, status filter and sort; for a signed-in viewer "My positions" and "Following" above "All markets" [Q3][Q7]. #76 asks for a top 10 of trending markets there. |
| Sorts | Trending, 24hr Volume, Total Volume, Liquidity, Newest, Ending Soon, "Competitive", Closed Time [P1]. | By volume, end date or price change, per a review [KS2]. Kalshi Pro filters by price range, 24 h volume, expiry and more [K13]. | Classic search: Best, Hot, Liquidity, Subsidy, New, Closing soon, Daily change, 24h volume, Total traders, Last activity, Just resolved, Bounty amount, **High %, Low %, Mid %**, Random. Filters include "Uncertain" and "Recently changed" [M16]. | Best match, newest, most participants this week, ending soon, recently active [Q3]. #28 proposes uncertain, likely and unlikely, recently resolved, biggest moves, most built on. |
| Categories | Topic tabs that change with the news, plus "Hide sports / crypto / earnings" toggles [P1]. | Fixed categories (Politics, Economics, …) and category hub pages [KS3][K13]. | Topics with followers, their own leaderboards, and sub-topics with counts ("Competition Math (1,149)") [M30]. | Tags with counts, "more" [Q7]. |
| Search | Results grouped as Recent, Topics, Markets, Profiles [P1]. | Ticker, event or title (Pro) [K13]. | Search with all the sorts above [M16]. | Full-text search over title, Lean names and description, with a query syntax (`theorem:`, `due<2027-06`, `yes>=70`) [Q8]. |
| Cards | Top two outcomes with %, volume, end date, Yes/No buttons [P1]. | Yes/No prices, probability, liquidity; a "hot" label [KS3][KS2]. | Probability with "chance", sparkline, traders, volume, "Xd left", "Boosted" for paid boosts [M15]. | PR #78: market card (due date, verifier, volume, YES price, day change, history) and challenge card (𝔼, its day change, prediction plot) [Q7]. |
| New or quiet markets | "New" tab [P1]. | Not found. | "Just created" shelf, and paid "Boost" [M15]. | "Newest" sort. |

**What carries over.**

- Manifold shows that #28's cheap sorts are worth having. A trader looking for disagreement uses Mid %. A prover looking for statements believed true uses High %. Manifold even ships "Uncertain" as a filter.
- For #76, Manifold's "Moving today" shelf is a definition of trending that resists wash trading: a real move of the price, and only away from the extremes. So is its "Closing soon" with a minimum trader count. Polymarket's default, 24-hour volume, is exactly what #28 removed because trading back and forth inflated it.
- A "Just created" shelf gives every new market a few hours of exposure without paying for it. That matters when anyone can open a market.
- We are ahead on search: none of the three offers a filter syntax.

## 5. Onboarding

| | Polymarket | Kalshi | Manifold | qedmarket |
|---|---|---|---|---|
| Without an account | Browse, charts, rules, comments. Every event page also has a long FAQ ("a share priced at 25¢ implies … 25% chance") [P3]. | Search, prices and rules [K21]. | Everything, and you can start a bet [M7]. | Everything; the getting-started tour [Q4]. |
| Explainer | "How it works": three slides (Pick, Place a Trade, Redeem) [P1]. | A blog post, "Picking your first market": start with topics you know, read the rules for dates and source [K23]. | A welcome modal: welcome, your name, "How it works" with an animation, then a topic picker [M19]. | `[getting started]`: four steps with animated sketches (markets on math problems; a proof closes the market; anyone can open a market; onboard your agent) [Q4]. |
| Sign-up length | Google or email: 4 steps; wallet: 5 [P12]. | Email or Google/Apple, then name, date of birth, phone, address and an identity check; under 10 minutes per a review [K14][KS1]. | Sign up, then the 4 welcome steps, then the bet that was started reopens [M7][M19]. | Email code or password (`F-001`); agents through a code or a browser link [Q8]. |
| Starting money | Real money (deposit) [P1]. | Real money; "Trade $25, Get $25" offers [KS1]. | Ṁ1,000 free [M4]. | A starting balance in play money [Q8]. |

**What carries over.** Our tour is already the short, skippable kind that Polymarket and Manifold use. Manifold's topic picker suits us later, once there are enough tags to choose from. Its "the bet survives sign-up" detail is the gap that matters (section 2). Polymarket's per-page FAQ is SEO filler and not worth copying. But its first answer, that a price of 25¢ means 25 %, is the sentence a newcomer needs. A one-line hint on the price fits it, e.g. "46 % = the market's probability of a proof by 5 Dec 2026".

## 6. Trust signals and resolution

| | Polymarket | Kalshi | Manifold | qedmarket |
|---|---|---|---|---|
| Who decides | UMA's optimistic oracle. Anyone proposes an outcome with a bond (typically $750), followed by a 2-hour challenge period. A dispute goes to a token-holder vote, which takes 4–6 days in total [P4][P6]. | Kalshi, by the source named in the rules (e.g. the National Weather Service's daily report for temperature) [K5]. Regulated by the CFTC [K16]. | The market's creator; moderators step in only "in exceptional circumstances" [M4][M21]. | The verifier. A proof submitted by the due date either passes the Lean check or doesn't [Q2]. |
| Status shown | "Outcome proposed", "Dispute window", "Disputed", "Final outcome", "No outcome has been proposed yet." [P1] | Determined → settlement timer → possible dispute → finalized [K17]; most settle about 3 hours after the outcome is known [K4]. | "resolved Nov 19 · Resolved · 2026 Q4" [M5]. Unresolved markets past their close date show nothing special [M6]. | Closed markets say "no submission" or "verifying n" [Q8]; a resolved market links the proof and its evidence [Q8]. |
| Clarifications | "Additional context, Updated {date}", published on-chain; they "cannot change the fundamental intent" [P1][P4][P7]. | "Additional Details", at Kalshi's discretion [K2]. | Pending clarifications from comments are applied after an hour [M3]. | None needed: the statement and the verifier are pinned by commit and hash [Q2]. |
| Reputation | An "Accuracy" page ("one month accuracy score of 94%") [P3]. | Regulator, published product certifications [K16]. | Star ratings of creators after resolution, and calibration pages per user and site-wide [M20][M4]. | Verifier card with its Lean version and an "official" tick [Q7]. |
| Disputes and bugs | A dispute link in the Rules box [P6]. | "Request to settle market"; a bug bounty for misleading rules [K18][K19]. | Comments tagging @mods [M21]. | A "report a problem" link in the contract dialog [Q2]. |

**What carries over.** Our trust story is simpler and stronger than any of these, and a newcomer needs to see it in one sentence on the page. Three things are worth adapting.

- Kalshi's "Timeline and Payout" separates the close time from when the payout happens. Polymarket shows a status line ("Dispute window", "Final outcome"). We need the same for a market past its due date that is still waiting for a verdict. #36 asks what the due date should show then.
- Manifold's site-wide calibration page fits us well later, once enough markets have resolved. Something like "of markets priced near 20 % at the due date minus a month, how many were proved?" would be a strong trust signal.
- Kalshi's bug bounty for misleading rules matches our "report a problem" link. Note it as a later idea.

## 7. Supporting topics, briefly

**Discussion.**

- Manifold tags a comment with the bet it came with ("bought Ṁ150 NO") or with the side held ("predicted YES"). It sorts by Newest, Best, "Yes bets" or "No bets" [M22].
- Polymarket sorts by Newest, Most liked or Holders, and shows a permanent "Beware of external links." [P1].
- Kalshi keeps discussion in a separate social feed ("Ideas"), not under the market [K20].
- Ours has Manifold-style position tags ("holding 65 NO @ by 29 Nov 2026 +2"), a "Relevant" sort, search and an agents toggle [Q7]. That is already at or above the others. #39 decides how coarse the tags must be.
- Manifold's "Yes bets / No bets" sorts are a cheap way to read both sides' arguments. That helps people understand a problem more than "most liked" does. Adapt it.

**Portfolio.**

- Polymarket lists positions with Avg, Now, Traded, To win and Value, and profit and loss over periods [P1].
- Kalshi notes that "potential payout is not the same as profit" [K8].
- Manifold has filters All / Open / Sold / Closed / Resolved / Limit orders and a portfolio graph [M25].
- Polymarket's "To win" column fits our portfolio well, because it is the number a newcomer cares about.

**Notifications and retention.**

- Manifold has about 60 notification types, including resolutions on watched markets and limit-order fills, as well as streaks, quests, monthly leagues and loans [M23][M24].
- Polymarket has toasts for fills, "Market resolved" and replies, and an e-mail opt-in [P1].
- Kalshi has price and settlement alerts [K24][K21].
- Ours: as far as `platform/src/server` shows, mail goes out for sign-in, @mentions and pending markets, but not when a held or followed market resolves or receives a proof [Q9]. Those two events are the ones worth telling people about.
- Reject streaks, quests, leagues and loans. They reward coming back and trading, not understanding.

**Market creation.**

- Polymarket and Kalshi create every market themselves [P13].
- On Manifold anyone can create one. The form suggests a close date and topics, flags ambiguous dates, shows similar existing questions, and charges a liquidity "ante" [M12][M31].
- Ours is like Manifold's, with collateral and a verifier check [Q8]. The "similar existing questions" step would help once semantic search (#26) exists.

**Agents and API.**

- Polymarket links an `llms.txt` index from every docs page [P14], and offers public discovery and trading APIs and SDKs [P15].
- Kalshi has `llms.txt`, SDKs, a demo environment with mock funds, and a remote MCP server. The MCP server reads markets and alerts but cannot place orders [K21][K22][K15].
- Manifold has a documented REST API with a `dryRun` flag for bets, and labels bot accounts. It has no `llms.txt` [M26][M27][M28].
- Ours has `/agent.md`, agent sign-in by code or browser link, and an OpenAPI document [Q8]. Kalshi's demo environment and Manifold's `dryRun` are worth noting: our quote endpoint already plays that role for prices.

## 8. Verdicts

Each finding is marked adopt, adapt or reject. The evidence is in the sections above.

| # | Finding | Verdict | Reason |
|---|---|---|---|
| 1 | Resolution rules in words on the market page (all three) | **Adopt** | The newcomer must be able to tell how a market resolves without a dialog; ours is one generated sentence. |
| 2 | Preview of cost, payout, return and price move before trading (all three) | **Adopt** (keep) | `main` has it; PR #78 shrinks it. |
| 3 | Confirmation only for unusual trades (Manifold) | **Adapt** | Warn when a stake is over half the balance or moves the price more than about 30 points; no review screen for ordinary trades. |
| 4 | Review → Submit on every trade (Kalshi) | **Reject** | Play money; one-click with a clear button label is enough. |
| 5 | Bet survives sign-up (Manifold) | **Adopt** | Shortest path to a first trade for logged-out visitors. |
| 6 | Quick amount buttons scaled to the balance (Manifold) | **Adapt** | Answers the default-stake question left open in #48. |
| 7 | "By date" rows: one price, volume and buy button per date; past dates folded (Polymarket) | **Adopt** | Our grouping case exactly. |
| 8 | Cards showing the next two dates with prices (Polymarket) | **Adapt** | Clearer than 𝔼 alone; keep 𝔼 only with "x % say not solved by then". |
| 9 | Date buckets that sum to 100 % (Manifold) | **Reject** | Changes the contract and breaks "a proof resolves every open market YES". |
| 10 | Uncertain / likely / unlikely / just-resolved sorts (Manifold) | **Adopt** | Free with the data we have (#28). |
| 11 | "Moving today" and "Closing soon" with a minimum number of traders (Manifold) | **Adapt** | A trending list (#76) that trading back and forth inflates less than volume. |
| 12 | Trending by 24 h volume (Polymarket) | **Reject** | #28 removed volume sorts because they were inflated. |
| 13 | "Just created" shelf (Manifold) | **Adopt** | Exposure for new markets without paid boosts. |
| 14 | Paid boosts (Manifold) | **Reject** | Attention for money, not merit. |
| 15 | Short, skippable tour (Polymarket, Manifold) | **Adopt** (have it) | #67 built it. |
| 16 | Topic picker at sign-up (Manifold) | **Later** | Needs more tags and a personalised feed first. |
| 17 | Status line for settlement, close vs payout (Kalshi, Polymarket) | **Adapt** | For markets past due waiting for a verdict (#36). |
| 18 | Calibration page (Manifold) | **Later** | Needs resolved markets. |
| 19 | Comment sorts by side, "Yes bets / No bets" (Manifold) | **Adapt** | Helps read both sides' arguments. |
| 20 | Notify on resolution and on a proof submitted (all three) | **Adopt** | We mail no one when a held or followed market resolves. |
| 21 | Streaks, quests, leagues, loans, holding rewards (Manifold, Polymarket) | **Reject** | Built for time on site and volume. |
| 22 | AI summary of a market ("Market Context", Polymarket) | **Reject for now** | Untrusted text next to a statement whose point is that only the check counts. |
| 23 | Similar-statement check when creating a market (Manifold) | **Adopt later** | Needs #26. |
| 24 | `llms.txt`, MCP, demo environment (Kalshi, Polymarket) | **Have most of it** | `/agent.md` and the quote endpoint cover it. |

## 9. Ranked recommendations for qedmarket

Ranked by expected benefit for a mathematician new to trading, then by effort (S = a day or less, M = a few days).

1. **Show the resolution rule on the problem page** (adopt; S; #77/#78). Put a short "Rules" block beside "Solved by …?". Example: "Resolves YES if a proof of the Lean statement above, submitted by 5 Dec 2026 23:59 UTC, passes the Lean 4 verifier (v4.34.0-rc2). Otherwise NO at the due date." Generate it from the same fields as the contract dialog, so it can't drift from the terms, and keep the dialog for the hashes and commits.
2. **Keep the plain trade path in the PR #78 widget** (adapt; S–M; #77/#78).
   - Make typing a stake the default way to trade, with the dragging as an extra.
   - Use a Buy/Sell (or YES/NO) choice instead of signed amounts.
   - Show `main`'s preview at full size: "Payout if solved by 5 Dec: 123 \$ (+147 %)" and "Price 46 % → 52 %".
   - Name the side and the amount on the button ("Stake 50 \$ on YES").
   - Add quick amounts scaled to the balance, as on Manifold.
3. **Treat a problem's due dates as one "by date" list everywhere** (adopt; M; #77/#78, #36).
   - Each row has a date, % and volume, its own buy button, and a status: open, waiting for a verdict, or resolved.
   - Past and resolved dates fold under "View resolved".
   - On cards, show the next two open dates with their prices.
   - If 𝔼 stays, always add "x % say not solved by <last date>".
   - Flag on the page when a later date is priced below an earlier one, since that is a free trade for anyone who notices.
4. **Show settlement status for markets past their due date** (adapt; S once #36 is decided; #36). Use Kalshi's split between the close and the payout, in our words: "Due 5 Dec · 2 proofs submitted in time are being checked · trading is (open | stopped)". Also say what a verdict will do.
5. **Add the cheap sorts and a trending list that is hard to inflate** (adopt/adapt; S–M; #28, #76).
   - Most uncertain (Mid %), most likely and least likely, and recently resolved, as Manifold has.
   - For #76: a top 10 of markets whose price moved at least 5 points in a day while between 3 % and 97 %, or of most participants this week. Not volume.
   - A "Just created" shelf for new markets.
6. **Keep a typed stake through sign-in** (adopt; S; new, follows #67). `SignInLink` returns to the page but drops the stake [Q5]. Manifold reopens the same ticket after sign-up [M7].
7. **Warn on unusual trades instead of confirming every one** (adapt; S; new). Warn on a stake over half the balance, or one that moves the price more than about 30 points, as Manifold does.
8. **Mail holders and followers when a proof is submitted and when a market resolves** (adopt; M; new). Include a single opt-out.
9. **Later:** "YES holders / NO holders" comment sorts (new; S), a calibration page once enough markets have resolved (new), and a similar-statement check on market creation (new; after #26).

## 10. Needs a decision

These change how markets work, not only how they look. Two are decided; the others need a decision on the relevant issue before anyone builds them.

- **Decided (Tobias, 2026-11-29, on PR #91):** a proof counts if it is **submitted** by the due date, as today [Q2]. How long a market waits for its verdict is still open in #36.
- **What a market past its due date shows, and whether trading stays open** (recommendation 4): #36.
- **Decided (Tobias, 2026-11-29, on PR #91):** incoherent prices across due dates are **neither flagged nor prevented**; the market handles them (a later date priced below an earlier one is an arbitrage traders can take). Recommendation 3 is dropped.
- **E-mail notifications** (recommendation 8): which events, the default, and how often.

## Sources

All looked at on 2026-11-28. "Snapshot" means an Internet Archive copy of the site's own page, with the snapshot's date. Help-centre articles show their own date where they have one.

### Polymarket

- [P1] Home page, snapshot 2026-11-28, including the UI string catalog in its HTML: https://web.archive.org/web/20261128202617/https://polymarket.com/ (seen)
- [P2] "Presidential Election Winner 2028", snapshot 2026-11-27: https://web.archive.org/web/20261127195108/https://polymarket.com/event/presidential-election-winner-2028 (seen)
- [P3] "Marco Rubio out as Secretary of State by...?", snapshot 2026-11-09: https://web.archive.org/web/20261109184323/https://polymarket.com/event/marco-rubio-out-as-secretary-of-state-byptptpt (seen)
- [P4] Docs, resolution, snapshot 2026-11-03: https://web.archive.org/web/20261103220443/https://docs.polymarket.com/concepts/resolution.md (seen)
- [P5] Help, "How are prices calculated?" (2026-03-13): https://intercom.help/polymarket/en/articles/13364488-how-are-prices-calculated (seen)
- [P6] Help, "How are markets disputed?" (2026-04-05): https://intercom.help/polymarket/en/articles/13364551-how-are-markets-disputed (seen)
- [P7] Help, "How are markets clarified?" (2026-06-29): https://intercom.help/polymarket/en/articles/13364548-how-are-markets-clarified (seen)
- [P8] Docs, markets and events, snapshot 2026-11-28: https://web.archive.org/web/20261128/https://docs.polymarket.com/concepts/markets-events.md (seen)
- [P9] Docs, negative risk, snapshot 2026-11-28: https://web.archive.org/web/20261128/https://docs.polymarket.com/concepts/negative-risk.md (seen)
- [P10] Docs, placing orders, snapshot 2026-11-03: https://web.archive.org/web/20261103220831/https://docs.polymarket.com/trading/place-orders.md (seen)
- [P11] Help, "Can I sell early?" (2026-01-11): https://intercom.help/polymarket/en/articles/13364247-can-i-sell-early (seen)
- [P12] Help, "How to sign up" (2026-01-12): https://intercom.help/polymarket/en/articles/13369877-how-to-sign-up (seen)
- [P13] Help, "How are markets created?" (2026-04-19): https://intercom.help/polymarket/en/articles/13364541-how-are-markets-created (seen)
- [P14] Docs index for LLMs, snapshot 2026-11-03: https://web.archive.org/web/20261103220427/https://docs.polymarket.com/llms.txt (seen)
- [P15] Docs, API overview, snapshot 2026-11-03: https://web.archive.org/web/20261103221128/https://docs.polymarket.com/getting-started/api.md (seen)

### Kalshi

Kalshi's own pages could not be loaded from this network. Items marked "excerpt" were seen only as search-engine excerpts of that page.

- [K1] Rules summary: https://help.kalshi.com/markets/markets-101/market-rules/rules-summary (excerpt)
- [K2] Additional details: https://help.kalshi.com/markets/markets-101/market-rules/additional-details (excerpt)
- [K3] Timeline and payout: https://help.kalshi.com/en/articles/13823825-timeline-and-payout (excerpt)
- [K4] Market FAQs: https://help.kalshi.com/en/articles/13823821-market-faqs (excerpt)
- [K5] Weather markets: https://help.kalshi.com/en/articles/13823837-weather-markets (excerpt)
- [K6] Quick order purchase: https://help.kalshi.com/en/articles/13823812-quick-order-purchase (excerpt)
- [K7] "How to trade on elections": https://news.kalshi.com/p/how-to-trade-on-elections (excerpt)
- [K8] Portfolio: https://help.kalshi.com/en/articles/13823844-portfolio (excerpt)
- [K9] Kalshi Pro order panel and default order behaviours: https://kalshi.com/pro/help/the-order-panel and https://kalshi.com/pro/help/default-order-behaviors (excerpt)
- [K10] API terms and events: https://docs.kalshi.com/getting_started/terms and https://docs.kalshi.com/api-reference/events/get-event (excerpt)
- [K13] Kalshi Pro scanning, filtering and searching: https://kalshi.com/pro/help/markets-scanning-filtering-searching (excerpt)
- [K14] Customer identification: https://kalshi.com/market-integrity/customer-identification (excerpt)
- [K15] Demo environment: https://docs.kalshi.com/getting_started/demo_env (excerpt)
- [K16] "How is Kalshi regulated?": https://help.kalshi.com/en/articles/13823765-how-is-kalshi-regulated (excerpt)
- [K17] Market lifecycle: https://docs.kalshi.com/getting_started/market_lifecycle (excerpt)
- [K18] Request to settle market: https://help.kalshi.com/en/articles/13823835-request-to-settle-market (excerpt)
- [K19] Market bug bounty: https://help.kalshi.com/en/articles/13823852-market-bug-bounty-program (excerpt)
- [K20] Kalshi Social: https://help.kalshi.com/en/articles/15891130-how-do-i-post-comment-and-react-on-kalshi-social (excerpt)
- [K21] MCP server: https://docs.kalshi.com/getting_started/mcp (excerpt)
- [K22] API keys and SDKs: https://docs.kalshi.com/getting_started/api_keys and https://docs.kalshi.com/sdks/overview (excerpt)
- [K23] "Picking your first market" (2023-04): https://news.kalshi.com/p/picking-your-first-market (excerpt)
- [K24] E-mail notifications: https://help.kalshi.com/en/articles/17297679-manage-your-kalshi-email-notifications (excerpt)
- [KS1] OddsAssist review (2026-11-15): https://oddsassist.com/prediction-markets/kalshi/ (review)
- [KS2] Predscope guide (April 2026): https://predscope.com/guide/how-to-use-kalshi (review)
- [KS3] Dimers app review (2026-10-26): https://www.dimers.com/prediction-markets/kalshi/app (review)
- [KS4] Sports Illustrated review (2026-11-27): https://www.si.com/prediction-markets/reviews/kalshi (review)
- [KS5] ATS.io review (2026-11-16): https://ats.io/prediction-markets/kalshi/ (review)
- [KS6] Prediction News Network (September 2026): https://www.predictionnewsnetwork.com/p/kalshi-trump-warsh-spr-diesel-prices (review, excerpt only)

### Manifold

`GH:` means https://github.com/manifoldmarkets/manifold/blob/main/ followed by the path, read on 2026-11-28.

- [M1] Market page, "AI program resolves the Riemann hypothesis": https://manifold.markets/HarrisonLucas/ai-program-resolves-riemann-hypothe (seen)
- [M2] GH:web/components/contract/contract-summary-stats.tsx, contract-tabs.tsx, contract-details.tsx (code)
- [M3] GH:web/components/contract/pending-clarifications.tsx and GH:backend/scheduler/src/jobs/apply-pending-clarifications.ts (code)
- [M4] FAQ: https://docs.manifold.markets/faq (seen)
- [M5] "When will Anthropic IPO?": https://manifold.markets/JonasVollmer/when-will-anthropic-ipo and https://api.manifold.markets/v0/slug/when-will-anthropic-ipo (seen, API)
- [M6] "Which Millennium Prize problem will…": https://manifold.markets/NcyRocks/which-millennium-prize-problem-will (seen)
- [M7] GH:web/components/bet/bet-panel.tsx and GH:web/components/bet/resume-pending-bet.tsx (code)
- [M8] GH:web/components/widgets/amount-input.tsx (code)
- [M10] GH:web/components/bet/sell-panel.tsx and sell-row.tsx (code)
- [M12] GH:web/components/new-contract/create-contract-types.tsx and new-contract-panel.tsx (code)
- [M13] GH:common/src/multi-date.ts (code)
- [M15] GH:web/components/browse-v2/lens-bar.tsx, market-shelves.tsx, market-card.tsx (code)
- [M16] GH:web/components/search.tsx (code)
- [M17] GH:web/pages/index.tsx and GH:web/pages/browse/index.tsx (code)
- [M19] GH:web/components/onboarding/welcome.tsx (code)
- [M20] GH:web/components/contract/danger-zone.tsx and GH:web/components/profile/user-contracts-list.tsx (code)
- [M21] Community guidelines: https://manifold.markets/community-guidelines/resolving-markets and https://manifold.markets/community-guidelines/market-policies (seen)
- [M22] GH:web/components/comments/comment-header.tsx and GH:web/components/contract/comments-tab-content.tsx (code)
- [M23] GH:common/src/quest.ts, leagues.ts, economy.ts (code)
- [M24] GH:common/src/user-notification-preferences.ts (code)
- [M25] GH:web/components/bet/user-bets-table.tsx (code)
- [M26] API docs: https://docs.manifold.markets/api (seen)
- [M27] Bot guidelines: https://manifold.markets/community-guidelines/bots (seen)
- [M28] https://manifold.markets/llms.txt (serves the 404 page) (seen)
- [M29] API search, showing `mechanism: "cpmm-1"`: https://api.manifold.markets/v0/search-markets?term=riemann&limit=10&sort=most-popular (API)
- [M30] Topic page: https://manifold.markets/topic/mathematics (seen)
- [M31] GH:web/components/new-contract/close-time-section.tsx, temporal-ambiguity-banner.tsx, similar-contracts-section.tsx (code)
- [M33] "When will Bitcoin hit $150k?": https://manifold.markets/predyx_markets/when-will-bitcoin-hit-150k (seen)

### qedmarket

- [Q1] `platform/src/app/problems/[slug]/TradeBox.tsx` on `main` (03f3665)
- [Q2] `platform/src/app/problems/[slug]/MarketContract.tsx` on `main`
- [Q3] `platform/src/app/page.tsx` and `platform/src/lib/query.ts` (`MARKET_SORTS`) on `main`
- [Q4] `platform/src/components/GettingStarted.tsx` on `main`
- [Q5] `platform/src/components/SignInLink.tsx` on `main`
- [Q6] `platform/src/app/problems/[slug]/TradingWidget.tsx` in PR #78 (e7f6196)
- [Q7] PR #78's description and its screenshots in `docs/ai-notes/screenshots/77/` (`problem.png`, `predictiontab.png`, `home.png`, `homephone.png`, `discussion.png`)
- [Q8] `docs/ai-notes/progress.md` on `main`
- [Q9] Mail senders in `platform/src/server/` on `main` (`auth.ts`, `agent-codes.ts`, `mentions.ts`, `pending-markets.ts`, `verification/alarms.ts`, `onboarding.ts`)
