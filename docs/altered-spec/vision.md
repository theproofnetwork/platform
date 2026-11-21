# Vision

## Problem
<!-- What problem does this website solve? For whom? -->

Solving open mathematical problems is hard to incentivize. Classical prize competitions pay a fixed amount to the first
complete proof. They tie the reward neither to perceived difficulty nor to incremental progress, and they aggregate
no information about which problems are considered solvable.
Prediction markets aggregate exactly this kind of information in prices.

The central observation: formal verifiability of a proof gives a prediction market an objective settlement criterion.
Ordinary event markets lack this, because their outcome depends on an oracle that must interpret the world.

Thus we want to build an open market with an automated market maker ([platform.md](platform.md#core-concepts)), where anyone with an account from an allowed institution ([F-001](features/F-001-login.md)) can create a market for a formalized statement,
trade on it and submit a formal proof to settle it. The Platform is considered trusted.
Users are untrusted and profit-seeking. They might try to exploit the system.

The Platform should consider both humans and AI agents as first class citizens. UX being optimized for both.

The platform should be an open foundation which people can build upon with additional tools, projects, ...We don't want to force design decisions upon people or dictate them how to organize.
This includes the absence of a centralized entity judging mathematical progress in any way (e.g. defining what good theorems are, what good decompositions are, what counts as 'proved' [besides checking Lean formalization]). Instead we provide a framework and incentive system that steers the community towards advancing mathematical research.

## Users
<!-- Who uses it? What are they trying to get done? -->

We expect different non-disjunct user types:
- Mathematicians trading to get profit for their proving work (or their agents token cost)
- People trading to grow their investements (they will try to gain insights for an edge)
- Marketmakers trading to grow their investements (more information neutral)
- Hobbyists trading for fun
- Sponsors wanting to fund research on specific problems
