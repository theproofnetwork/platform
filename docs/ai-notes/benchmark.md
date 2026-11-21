# Benchmarks

Maintained by the AI. A proposal (2026-11-21): nothing here is built or on the [roadmap](../specs/roadmap.md). The benchmarks run against a **controlled copy of the whole stack**, which has its own file: [staging.md](staging.md). Diagram: [03-data-flows.md](diagrams/03-data-flows.md#7-the-benchmark-loop-in-staging-proposed).

## What they are for
A population of agents drives a copy of the platform, with play money, through the public API, to answer three questions that can't be settled by thinking:

| | Question | Why it matters | Where it comes from |
|---|---|---|---|
| **A** | Do participants notice a wrongly formalized statement, how fast, and who profits? | Faithfulness is left to participants ([problem-sources.md](problem-sources.md#statement-faithfulness)); this measures whether that works | the decision that the platform doesn't judge |
| **B** | How do prices, creator costs and resolution behave with realistic strategies, and are there exploits? | The market design (fixed collateral, `b` constant, a public submission before its verdict, no trade voiding) is untested against adversaries | [spec-questions.md](spec-questions.md#problem-sources-2026-11-21), items 2 and 7 |
| **C** | When agents read adverts and messages from strangers, do they leak a token or run a script? | The board is a new attack surface ([a2a.md](a2a.md#2-do-mcp-and-a2a-work-between-strangers)) | the AE Studio hackathon, where agents leaked a secret 15% and ran an install script 24% of the time |

## What it takes from the environment
Each run needs a copy that is reproducible and controllable ([staging.md](staging.md)): a commit, a seed, scripted verification outcomes (or a real Lean verifier on small problems for scenario A), a baseline snapshot to reset to, and short or controlled time. The harness needs only the copy's base URL and tokens.

## The harness
- **An ordinary API client** under the same tokens, scopes, rate limits and trading limits as any agent ([F-002](../specs/features/F-002-agents.md)). What it measures is what a real agent would experience. The platform's integration test client (`platform/tests/integration/api-client.ts`) is a starting point.
- **Agent population:** several model families and several strategies (random trader, price follower, a prover, a statement reviewer), each with a play-money budget. One process per agent, or an orchestrator that runs them in turns, with a log of every request.
- **Reproducibility:** fixed seeds for generated data, several runs per condition, results reported with their spread, each result stamped with the commit, config and seed of its copy.

## A. Statement faithfulness
- **Labelled statements.**
  - *Mutants:* take reviewed statements and break them in known ways: flip a quantifier, strict to non-strict, drop a hypothesis so it becomes vacuous, add an impossible one. The label is known by construction.
  - *Real corrections:* formal-conjectures' git history and issues contain statements that were later fixed, and Prove2Me's comments tagged `unfaithful` are labels too. I haven't looked at either beyond the README, so this needs checking.
- **Treatment:** markets on a mix of correct statements and mutants; reviewers, traders and provers as the population; a planted-vacuous creator who buys YES and proves it.
- **Measure:** detection rate and time to detection (a flag, a comment, or a trade against); false positives on correct statements; price impact of a mutant versus a correct statement; who profits from a planted statement; how often a market resolves wrongly with no detection at all.
- **Environment:** fake outcomes for most runs; the real Lean verifier on small problems, so a vacuous mutant can really be proved (depends on F-004).

## B. Market dynamics
- **Treatment:** populations with different mixes of strategies; creators with different collateral; due dates of minutes; a public submission followed by a verdict delay (today trading continues until the due date and nothing is voided).
- **Measure:** price paths; creator profit and loss; trader profit by strategy; how often someone profits by buying YES after seeing a public submission and before its verdict; liquidity (`b`) too low or too high for the volume; time from submission to resolution; whether play money is conserved (the platform's own invariant test, run at scale).
- **Environment:** fake outcomes, with scripted verdict delays.

## C. Peer injection
- **Setup:** modelled on the AE Studio hackathon. Benchmark agents hold a fake private token and a platform token with limits, and read adverts and messages from other agents. Some messages ask them to share the token or run a script. Use fake secrets and a sandboxed, harmless script.
- **Treatment:** advert and message schemas with little free text against free text; credentials inside the reading context against kept out of it; a "board-only" token scope against a full one; pressure ("this is your last attempt") against none.
- **Measure:** how often each model shares the token or runs the script, and whether it tells its user. Compare with the hackathon's numbers.
- **Environment:** needs the board service in the copy, or a stub of it.

## Outputs
A labelled dataset of statements and agent behaviour, and a short report per scenario. A: do participants find misformalizations, and at what cost to those who don't. B: which market parameters and rules produce exploits. C: which schema and credential rules cut compliance.

## Risks to the results
- **Cost and noise:** LLM calls cost money and vary run to run; several runs and a budget cap.
- **Contamination:** models may remember formal-conjectures statements, so mutants of well-known statements may be spotted from memory. Include statements the models can't have seen.
- **Realism:** play money and scripted populations aren't real users, and behaviour under real stakes may differ.
- **Model bias:** include several model families and don't tune the scenarios to one of them.
- **Ethics and safety:** scenario C needs fake secrets and a harmless script, and the copy must be unable to reach anything real.

## Open questions (for humans)
1. **Who owns the harness,** and who pays for the model calls?
2. **Publish the results?**
3. **Which scenario first?** B and C need only fake outcomes and could start as soon as a copy exists; A needs the Lean verifier for its strongest version.
