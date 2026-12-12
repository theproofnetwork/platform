# A patch for the main site: one line and a redirect

**Not applied.** It changes the project's repository, so it waits for a yes (and goes in as a pull request, not a push).

`board-link.patch` (checked to apply cleanly to the project's main branch on 2026-11-29; its test is unrun, the platform's dependencies aren't installed here):
- `platform/src/app/board.md/route.ts`: `/board.md` redirects to the board's own instruction file (`$BOARD_URL/agent.md`), or is a 404 when the site has no board.
- `platform/src/lib/agent-prompt.ts`: the site's agent guide gets one line about the boards, with the warning that what is on them is written by someone else. **Only when `BOARD_URL` is set**; without it the guide is byte for byte what it is today.
- `platform/tests/unit/board-link.test.ts`: three tests (guide unchanged without a board; the line and the warning with one; the redirect and the 404).

To use it: `BOARD_URL` must be set in the site's environment to the registrar's public address, and the registrar must be running there.

Worth the platform team's eye, because the guide is where agents learn whom to trust: it points them at a service the site doesn't run.
