# Progress

Maintained by the AI.

## Done
- 2026-11-21: Researched how proof verification (leanvfy) could run on the platform, using the Riemann Hypothesis Lean proof as a stress test. Logged 7 open questions in [spec-questions.md](spec-questions.md#proof-submission-and-verification-logged-2026-11-21). No code yet.


- 2026-11-21: Rebased the architecture on acceptodds plus Lean verification. Same stack, with the newest versions within each major and Postgres 19. The verification service is an API client, and verifiers are container images. Logged where the specs ask for more than acceptodds in [spec-questions.md](spec-questions.md#acceptodds-alignment-2026-11-21).

## In progress

## Next
- Runner (F-003). The plan is in [architecture.md](architecture.md#plan-how-to-proceed-2026-11-21). Waiting on: F-003 in `specs/roadmap.md` Phase 1, and the leftover "tier" mentions removed from F-003.
