# F-004: Lean verifier

## Purpose
<!-- Who is this for, and what does it let them do? -->

The platform associates markets with a challenge and a verifier.
Submissions are verified by that verifier in a sandboxed runner by the platform.
The platform is trusted to run exactly the verifier code. However submissions are
not trusted and shouldn't interfer with the verification.

Our thread model matches the one specified in https://github.com/theproofnetwork/leanvfy.
For excessive use user will have to pay themselves, but they should have a free quota that replenishes over time.

This file describes one platform provided verifier, the Lean verifier.
There is a seperate feature file describing how the runner system works.

## How it works
<!-- The behavior from the user's point of view, step by step. -->

Basically we want to port the https://github.com/theproofnetwork/leanvfy code
(we hold the copyright and license) to match how our platform expects verifiers to work.
We no longer want to run on github actions or provide attestations but keep the same
thread model and verification logic.
