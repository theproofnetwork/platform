# Project rules

This website is built from human-written specs. Read `specs/README.md` before starting work.

## Specs are read-only
- Never edit anything in `specs/`, this file, or `.claude/settings.json`. Don't try to get around the write protection.
- If a spec is unclear, wrong, or contradicts another spec, don't guess or quietly work around it. Log it in `ai-notes/spec-questions.md` and tell us.

## How to work
- Before starting, read `ai-notes/architecture.md` and `ai-notes/progress.md`.
- Build features in the order given in `specs/roadmap.md`.
- Before building a feature, open every mockup its spec links to.
- You choose the tech stack. Record each significant choice and the reason in `ai-notes/architecture.md`, and don't replace an earlier choice without asking.
- After finishing work, update `ai-notes/progress.md`.

## Quality baseline
- Each acceptance criterion needs an automated test. Name the test after the criterion's ID, such as `F-001-AC1`.
- Never commit secrets.
- Treat all user input as untrusted.
