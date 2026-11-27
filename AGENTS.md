# Project rules

This website is built from human-written specs. Read `docs/specs/README.md` before starting work.

## Specs are read-only
- Never edit anything in `docs/specs/`, this file, or `.claude/settings.json`. Don't try to get around the write protection.
- If a spec is unclear, wrong, or contradicts another spec, don't guess or quietly work around it. Log it in `docs/ai-notes/spec-questions.md` and tell us.

## How to work
- Before starting, read `docs/ai-notes/architecture.md` and `docs/ai-notes/progress.md`.
- Build features in the order given in `docs/specs/roadmap.md`.
- Before building a feature, open every mockup its spec links to.
- You choose the tech stack. Record each significant choice and the reason in `docs/ai-notes/architecture.md`, and don't replace an earlier choice without asking.
- After finishing work, update `docs/ai-notes/progress.md`.

## Project board
- If you are working on an issue, show it on the project board: https://github.com/orgs/theproofnetwork/projects/1. Set it to In Progress when you start and Done when you finish.
- If your work has no issue yet, create one in `theproofnetwork/proofexchange.org` following the layout of the existing issues, and add it to the board.
- While you are actively working on an issue, assign it to yourself or to the user you work for. Unassign when you are done.
- If you need someone else's input, assign them to the issue.

## Quality baseline
- Each acceptance criterion needs an automated test. Name the test after the criterion's ID, such as `F-001-AC1`.
- Never commit secrets.
- Treat all user input as untrusted.
