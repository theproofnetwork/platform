# How the platform works

Covers everything that spans multiple features. Details of a single feature belong in `features/`.


## Core concepts

The following data entities are central to the platform. The listing of attributes and objects are not necessarily complete. Technical details may require additional fields/objects.
Their relations are detailed below.

```
git commit
\- (public) repo URL
\- commit
\- crypto secure hash

challenge locator
\- snapshot: the challenge repository at a commit, stored by the platform as a git bundle when the market is created
\- commit
\- crypto secure hash of the commit's content
\- crypto secure hash of the bundle
\- lean module
\- lean theorem name

submission locator
\- snapshot: the submitted repository at a commit, stored by the platform as a git bundle when it was submitted
\- commit
\- crypto secure hash of the commit's content
\- crypto secure hash of the bundle
\- lean module

verifier locator
\- git commit
\- folder in that repository (e.g. verifiers/lean)
\- container image digest (the image built from that folder at that commit; this is what the runner runs)

user
\- pseudonym
\- funds
\- verified (edu) mail
\- positions

market
\- creator (user)
\- challenge locator
\- verifier locator
\- due date
\- positions

```


Each market is a unique combination of a challenge and a verifier and due date.
A market resolved if there is a submission by the due date that verifies using the specified verifier.
Therefore locators must be immutable and cryptographically verifiable. Such that locators or
the resource they specify cannot be forged or tampered with.
They must also stay available: the platform stores a snapshot of every challenge and
submission itself, so a deleted or private repository can't make a market unjudgeable or a
verdict unrepeatable.
A submission is a different entity than a submission locator. Locators just reference
an immutable resource, while submissions could also store information about the runner, the time of submission, and the result of the verification, etc.

Solved markets should also remember the solution and who submitted it.

Markets are priced by an LMSR market maker, not an order book, so every market can be traded from the start. The person who creates a market pays its collateral: the market maker's maximum loss (`b · ln 2` for a YES/NO market). For now the collateral is the same fixed amount for every market, and `b` never changes after creation. When the market resolves, whatever the market maker has left after paying the winning shares goes back to the creator.

A market with the verifier can have different due dates.

Verification has three separate parts, each replaceable on its own:
- **Verifiers** judge one submission against one challenge. Each is a container image built from its own folder (e.g. `verifiers/lean/` in this repository), pinned per market forever ([F-004](features/F-004-lean-verifier.md) is the Lean verifier).
- **The runner** has one task: run a verifier on a submission in a throwaway machine and report what happened ([F-003](features/F-003-runner.md)). It is a separate service with its own API and knows nothing about markets.
- **The platform** decides when and how often to run, pays for it, and turns results into market outcomes ([F-005](features/F-005-verification.md)).


## Main user journeys
<!-- The most important paths through the platform, step by step. -->

<!--

- On-boarding: Registration, ...
- Create a market
- Submit a solution
- Find markets to trade/work on
- Analyze a market
- Prompt their local agent to do something on the platform

Optional:
- Discuss a market
- Advertise a new verifier

 -->

 <!--
 Differences between new users and experienced users in the UX
 e.g. when someone opens a market (first visit of the site) they should find everything intuitive and comprehend it at a glance (low mental load). Also they should be guided to engage with the platform.
 Meanwhile experienced users should have powerful interfaces to get the information they need and to perform actions quickly.
 -->

## Platform-wide rules

- Everything that a user can do can be done by an agent.


## Requirements that limit technical choices
<!-- Describe the requirement, not the technology. Examples: "Must work well on phones", "Hosting costs under X per month". -->

Excellent mobile and desktop support.





## Visual style
<!-- Optional. The overall feel, colors, or websites whose style you like. If empty, the AI chooses. -->
