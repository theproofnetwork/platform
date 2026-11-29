I am reviewing your (claude) work on the ui overhaul and writing down notes and suggestions on what to change.

# Leftover/New Edits

## Dashboard
- [x] dashboard: right align onboard your agent button
- [x] dashboard: not only the how it works should be collapsed but also the heading "Bet on what gets proved". Collapse: X on the right-hand top. Expand: just like now.
- [x] dashboard search box shouldn't need enter either

## Ranking page
- [x] ranking: Always show you your own row, even if you're not on the public list. Only you would see it, so the privacy rule still holds.
- [ ] Seed more traders, including dev, so the collapsing is visible.

# Edits

## All pages
- [x] some tooltips should pop up immediatly on hover (when moving the cursor over an element). Check each whether this applies. Sofar
    - [x] hover on verified checkmark
    - [x] trader count on challenge page
    - [x] Search syntax should popup without clicking but on hover already
    - [x] same for the more button in the tag list of the same page
    - [x] market details in the "Solved by" table
- [x] typing in a search bar should filter without pressing enter.
- [x] search bars should have a clear button.
- [x] graphs: change 0,0.5,1 to percent on all pages
- [x] checkmark instant hover tooltip is still missing
- [x] Rename admin user to qedmarket and show the offical checkmark (e.g. in comments, market pages, etc.)
- [x] remove the comparison page, it was accidentally committed

## Header bar
- [x] Add icons to the header bar buttons to make them more recognizable.

## Dashboard
- [x] dashboard, my positions. Cards list positions in multiple rows. Stack them in the same line with wrapping to use the full width of the card too.
- [x] dashboard: replace title and abstract with more slogan like explanations, e.g. take the onboarding screens as 4 boxes next to each other or a panel slider on mobile/narrow viewports.
- [x] fix https://github.com/theproofnetwork/proofexchange.org/issues/76 and make "Markets" in the header bar show all markets while the dashboard only shows positions, following and trending/top markets.
- [x] onboard agent panel has a weird button style, this should be changed

## Markets page
- [x] Markets page: button to open a new market

## Market and challenge cards
- [x] on the challenge cards, prioritize the E-value to sit under its line. That is drop the "today" text if it pushes the E-value to the side.
- [x] on the challenge cards, replace "today" by "now" which is shorter

## Challenge page
- [x] Why can't I open a new deadline for P110?
- [x] challenge page, problem description: collapse if too long, with "show more/less" button.
- [x] challenge page: make sure source line count is summed over all files of a challenge (repo)
- [x] challenge page, tag view: unclean (native) scroll bar, also mouse wheel when hovering over it should scroll horizontally
- [x] challenge page: change "today" to "now" in all the graphs.
- [x] challenge page: the range selector doesn't work on an hourly scale
- [x] challenge page: the range selector should be available for the prediction tab too
- [x] date markers in an hourly zoom still only show the date which results in multiple markers with the same label. Instead they should switch to the hour at some zoom level. Markers on the same date do not need to repeat the date of a previous one.
- [x] prediction and history tab of challenge view: regular date markers on the x-axis
- [x] challenge page, history view: drop figure subtitle.
- [x] challege page, history tab: under the graph there is still a legend which should be dropped since it now sits in the table next to the graph
- [x] challenge page, prediction tab: remove subtext "expected date, ..."
- [x] challenge page, prediction tab: add hover explanation to the expected value shown
- [ ] make hover tooltip of expected label in challenge view shorter, more concise.
- [x] challenge page, prediction tab: currently hovering over a dot highlights it and the corresponding market like it should. However this is to strict, same thing should also happen on the whole vertical line and in its proximity (e.g. 25% of the distance to the next dot).
- [x] challenge page, trade tab: make table scrollable and auto load rows when reaching buttom. Don't expand its size vertically.
- [x] challenge page, trade tab: selecting a market deadline in the "solved by" table should filter trades in this table.
- [x] styled popover for market details in "Solved by" list.
- [x] challenge page, trading widget, staged trades: clicking on them selects the market as it should. However only for the first column, this behaviour should be extended to the whole row.
- [x] challenge page, trading widget: the range selector from the prediction tab should also zoom the trading widget's timeline. Add an indication if a staged bet moves off screen.
- [ ] challenge page, trading widget: when users have positions the blue user believe bar should start in this position instead to reflect that instead of starting in the market belief. Then moving the slider up/down shows the difference to the current position in red/green. Moving up while holding NO tokens first stages sells for those before staging buys of YES and the same goes for moving a slider down.
- [x] challenge page, related markets: hover is buggy when moving cursor from one related pane to the other
- [x] challenge page, related markets: use large hover panel.
- [x] apply sorting in subcomment sections

## Open market page
- [x] Open market page: Select verifier: use verifier cards

## Submit proof page
- [x] Submit proof page: steal some elements from the challenge page: title, theorem source box.

## Verifier page
- [x] The lean verifier page looks like it still belongs to the old runner system in places. The checkmark should get the same hover as the others (move this into a reusable component if you haven't done so). Update the description of the verifier. The page should show release date, user that released it, number of markets and total volume on them next to the title. Below the info box, show other versions of the same verifier if they exist. Below that show top/tredning markets with the verifier and a button to open the market list with a filter to the verifier pre-entered. In the info box also show which parameter the verifier exposes and what submissions have to provide as parameters (taken from the json). Also there seem to be two verifiers available in the dev build, if one of them is still the legacy one it should be dropped.

## Portfolio page
- [x] Portfolio page: too much unnecessary text. UI should be self-explanatory and need little extra text. Keep table 1, drop table description and the text above it. Keep the section heading "Summary". Same for the following tables.
- [x] Same table: Make the footnotes more precise, concise while shorter. Also it is hard to understand what they mean in its current wording. Make the footnote references hoverable to highlight the corresponding footnote. Same for the other footnotes on this page. Apply this also to the positions table on the challenge page (use a reusabel component).
- [x] That the value heading is clickable to switch between absolute and relative is not obvious and a footnote won't help. Use a different UI element, like ($/%) where the current selection is underlined.

## Ranking page
- [ ] Ranking: show all traders but collapse all after the top 10. Highlight own account, show uncollapsed 5 traders above and below own account. Add search bar to search for other traders (e.g. friends)
- [x] Ranking: drop the table heading, tighten/shorten the subtext of the table.

## Settings page
- [x] Settings page: display balance and email vertically next to account name and handle in a separate column
