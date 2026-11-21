# Pen-test findings

Security reviews of the proof runner (`runner/`, F-003) and how it uses the Lean verifier (`verifiers/lean/`, F-004). The interface to the platform is the runner's HTTP API and its published schemas.

| Date | Report | Tester | Base commit | Status |
|---|---|---|---|---|
| 2026-11-21 | [2026-11-21-runner-fable.md](2026-11-21-runner-fable.md) | Claude Fable 5.2 agent | `58aac5e` (runner code unchanged in `7f0f841`) | done |
| 2026-11-21 | (pending) | Claude Opus 5.5 agent, independent | `58aac5e` | running |

## Assumptions for all reports
- The Lean verifier itself (leanvfy-derived scripts by real-yfprojects: fetch, git-jail, sandboxed build/export, comparator, toolchain lock) is assumed to be as safe as it claims. The tests target misuse around it, not Lean's kernel or the comparator's internals.
- The attacker is an untrusted, profit-seeking submitter or market creator. The platform is trusted.
- All attacks ran locally on a dev machine. No cloud accounts, no attack traffic to third-party hosts.
