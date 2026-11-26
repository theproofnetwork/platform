# F-003: Runner System

## Purpose

The runner system implements something similar to github actions. On a submission to a market, the corresponding verifier is scheduled with the submission and challenge as inputs.

For now we only support the platform provided lean verifier but in the future the community may publish their own verifiers. Thus the runner system must be designed to be agnostic to the verifier and must be secured against malicious verifiers.

A runners resources like CPU/GPU, memory and disk space should be configurable per submission.
However, in the beginning users won't be able to modify these configurations.

Runners should be metered and track their cost. In the future, users
will have to pay for their usage. For the beginning they have a free quota.
Thus the runner system must support both pay as you go and top up based models where the user has a budget they can spent. Once the budget is depleeted, the runners will stop so that the user does not incur any additional cost.

The software stack of the runner system should be flexible to run on different cloud providers,
scalable and cost effective. Optimally it is modular in a way that allows swapping out the isolation/virtualization technology easily (e.g. gvisor with microVMs).
