# F-000: Feature name

## Purpose
<!-- Who is this for, and what does it let them do? -->

The platform associates markets with a challenge and a verifier.
Submissions are verified by that verifier in a sandboxed runner by the platform.
The platform is trusted to run exactly the verifier code. However submissions are
not trusted and shouldn't interfer with the verification.

Our thread model matches the one specified in https://github.com/theproofnetwork/leanvfy.
One difference: in leanvfy the prover pays for the run, so denial of service is out of scope. Here the platform pays, so using up CPU, memory or disk is in scope. The runner's limits and budget bound it ([F-003](F-003-runner.md)).

This file describes one platform provided verifier, the Lean verifier.
There us a seperate feature file describing how the runner system works.

## How it works
<!-- The behavior from the user's point of view, step by step. -->

Basically we want to port the https://github.com/theproofnetwork/leanvfy code
(we hold the copyright and license) to match how our platform expects verifiers to work.
We no longer want to run on github actions or provide attestations but keep the same
thread model and verification logic.

The lean verifier should be its own github repo to match how this platform handles
verification locators.

The allowed axioms are `propext`, `Classical.choice` and `Quot.sound`, as in leanvfy. This is the "allowed list" in [F-003](F-003-runner.md) AC1.