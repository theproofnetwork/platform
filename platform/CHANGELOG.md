# Changelog

What changed on qedmarket that people can see, newest first. The site shows this file at `/changelog` and as an Atom feed at `/changelog/feed.xml`.

A pull request that changes what people see adds a line here: under the newest entry, or as a new entry at the top. Write for people who use the site, in plain sentences, not commit titles; leave out what only the code shows. An entry is a line `## YYYY-MM-DD`, an optional short title after the date, and a list. Dates are the day the change was merged.

A line a person writes by hand is a quote that starts with `> **From the team:**`, with a blank line after it. The page shows it in a box with a label, tags the entry "By the team" beside its date, and the feed keeps the words. Lines without it are drafts, made from the merged pull requests and meant to be edited. A team line is optional: most entries have none, and none is left as a placeholder.

## 2026-12-08

- Institution icons use the official website in the Research Organization Registry when available. New accounts from alternate email domains can appear on the same institution board.

## 2026-12-07 Daily trading bonus and activity

- Your first fill of each UTC day pays a daily trading bonus of 50, when the fill is at least a quarter of the bonus. A market order counts, and so does a limit order, also when someone else fills it.
- The trade box says what fill earns today’s bonus, or that it is earned, with your streak. An order that earns it says so, and the portfolio’s trade history lists each bonus, also one a resting limit order earned while you were away.
- Profiles show an activity calendar of the last year, one square a day, shaded by the volume traded that day, and the trading streak: the days in a row with a fill, the current run and the longest.
- A quieter header and home page: the GitHub icon shows without the version number beside it, and "How it works", once hidden, is a small link in the middle. The About page links the changelog beside its title.

## 2026-12-06

- More institutions show their icon, from their own website: old-style `favicon.ico` files are read too. A new institution's icon appears as soon as its first person signs up.

## 2026-12-05 Limit orders and the order book

> **From the team:** Added an order book and LMSR market hybrid for high-liquidity markets.

- A market can be an order book. You place a limit order at the price you want, and it waits until someone trades with it. You can also buy or sell at once at the best price.
- The problem page shows the order book: bids, asks, the spread and your own orders. "Full book" lists every price level.
- Open orders are listed on the market. You can cancel one, or all of them. The funds on hold are shown.
- The market maker pulls its quotes as the book fills with real orders, and re-quotes when the depth drops.
- The timeline estimate can be placed as limit orders, one for each date you pick.
- The price of a book market is the mid of the best bid and ask.
- Trades pay a fee of 0.5% of the smaller of price and 1 − price.
- Free market openings work as soon as you have a gift. The platform covers the standard collateral automatically from @qedmarket.
- The official @qedmarket account can open and fund markets. It cannot place market or limit orders.

## 2026-12-04 Votes, institutions, profiles and more

- Comments can be voted up and down, and the discussion has a Top sort. A comment far below zero starts folded, and any comment and its replies fold with the [–] at its left.
- You can change your handle, once every 30 days, and delete your account, both on the account page. A deleted account is removed after 7 days; signing in before that cancels it.
- Institutions have pages: a ranking of institutions at `/institutions`, a page for each one, and a comparison of up to four side by side. The rankings and an institution's page have a share button and show a preview picture when the link is pasted.
- The totals of an institution count everyone from it. A person who hides their institution is taken off its list, not out of its totals.
- A market page lists its holders with their exact shares and, once the market is resolved, what each of them earned.
- Site numbers at `/stats`: accounts, trades, volume, proofs and more, for the last day, week, month and all time. A thin bar at the top of every page shows a few of them when there is something worth saying; it can be closed.
- Profiles can link to GitHub, ORCID, X, Bluesky, Mastodon, LinkedIn and a website. The profile page is less crowded: what a person did comes first, the rest is under More.
- Sharing a problem shows the text and the link before anything is posted. The picture is an option, and sharing works on phones.
- Text boxes for descriptions and comments have a toolbar for Markdown and TeX.
- The price history chart starts at the first market of a problem. Press and drag on a chart, with a finger too, to see the change from where you started.
- A problem page has a "Let your agent work on it" button with a prompt to copy.
- On the home page, once a tag is chosen, the Tag list offers only the tags that can still be added, with their counts.
- Opening a market: the suggested due date skips days that already have a market, a refusal says what to change, and the balance at the top is up to date afterwards.
- Every trader has one free market opening. Traders who were already here were given one too. The Open tab is marked while one is available.
- The Activity tab shows the YES price for every trade, whichever side was bought.
- A card shows the change of a problem's expected date in days, with a sign, and no red triangle.
- The top bar has an About tab and a GitHub mark.

## 2026-12-03 Filters, sorting and the ranking

- The home page and the ranking have a filter bar: choose a field, see what is set as chips, and pick how to order.
- Markets can be ordered by most uncertain, most likely, least likely and recently resolved.
- The home page has a Load more button instead of loading more while you scroll.
- The ranking is ordered by net worth, and the platform's own account is left out of it.
- An institution shows on the ranking only once more than 5 confirmed accounts are from it.
- Sharing a problem: copy or download its picture, or embed it in a page.
- In the trade box a minus sign before an amount switches between Buy and Sell, and text it cannot read says why.
- TeX in a problem's title is drawn as maths.
- A long comment is cut at about 20 lines, with a Show more button.
- Someone who submitted a proof sees the steps of its check while it waits for a verdict, and a step that failed on their code says why.
- Admins can remove a comment, and the removal is recorded with a reason.

## 2026-12-02 Faster pages

- Pages are faster. The top bar and the headings appear at once, and each part fills in as its data arrives.
- An address that cannot sign up is told how to ask for access, and admins can invite a single address.
- A search with a filter it cannot read, such as `p=np`, now searches that text instead of dropping it, with a hint to put it in quotes.
- A market can no longer be opened on a problem that is already solved.

## 2026-12-01

- Formulas in comments and descriptions are drawn correctly.

## 2026-11-30

- The About page explains why prediction markets, and how rewards work.
- The ranking can be narrowed to one institution. People choose whether their institution is shown beside their name.
- A Pro layout setting on the account page brings back the problem page with the trading widget under the charts.

## 2026-11-29 A new look and terms of use

- A new look: a top bar with Markets, Portfolio, Ranking, Open and Submit, new cards for markets and problems, a new problem page and trade box, and a ranking page.
- Terms of use at `/terms`. They are agreed to at sign-up, and asked again when they change.
- Admins can pause, resume and void a market, with a public reason. Blocking a verifier or a challenge pauses its markets.
- When the check of a proof cannot finish, its market waits two days instead of settling NO.
- A submission is public only once it has passed. Until then only its submitter and admins can see it.
- Holders and followers of a problem get a mail when its markets resolve, listing each market and its outcome.
- The portfolio shows what resolved markets paid out and the collateral they returned.
- Signing in or signing up brings you back to the page you were on, with what you had typed.
- Opening a market starts with a ready verifier. A pasted GitHub file link fills in the commit and the module, and the due date can be 30 days, 90 days or a year out.
