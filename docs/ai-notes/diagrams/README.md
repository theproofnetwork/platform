# Diagrams

> **History.** The old stack (`runner/`, `verifiers/lean`, `docker-compose.prod.yml`) was removed on 2026-11-25. What runs now: [backend-redesign.md](../backend-redesign.md).

Maintained by the AI. Visualizations of how the platform is put together. Updated 2026-11-21: **they show the stack before the backend redesign** ([backend-redesign.md](../backend-redesign.md)), and change at the cutover.

| File | Answers |
|---|---|
| [01-services.md](01-services.md) | What runs where, and which parts are built |
| [02-data-stores.md](02-data-stores.md) | What data is stored where, who may change it, and which of it is trusted |
| [03-data-flows.md](03-data-flows.md) | How data moves: importing problems, trading, verification, settlement, agent-to-agent contact, the benchmark, the statement check |
| [04-infrastructure.md](04-infrastructure.md) | What infrastructure code would drive what, and what the runner creates at run time |

## How to view
The diagrams are [Mermaid](https://mermaid.js.org/) blocks, and the formulas are LaTeX (`$$ … $$`). GitHub renders both. In VS Code, use the built-in Markdown preview with the extension "Markdown Preview Mermaid Support".

## What they are based on
- **Decided architecture:** [../architecture.md](../architecture.md), the specs in [../../specs/](../../specs/README.md) and the progress in [../progress.md](../progress.md).
- **The code:** the platform's real table definitions in [`platform/src/db/schema.ts`](../../../platform/src/db/schema.ts), and the runner's API in [`runner/`](../../../runner/).
- **Proposals** (not decided, and not built) come from [../infrastructure.md](../infrastructure.md), [../problem-sources.md](../problem-sources.md), [../a2a.md](../a2a.md), [../staging.md](../staging.md), [../benchmark.md](../benchmark.md) and [../certificate.md](../certificate.md). They are drawn with dashed lines, or marked *proposed*.
- **Not followed:** [`platform/ARCHITECTURE.md`](../../../platform/ARCHITECTURE.md) is older than the code. It still describes a `qedmarket` with a QED token, a `chain` service and private submissions; the code and [../architecture.md](../architecture.md) use play money, and submissions are public from the start.

## Legend
- **Blue:** the trusted platform. **Orange:** the runner and what it starts. **Red:** untrusted users and untrusted outside data. **Grey:** third parties. **Green:** outside the market infrastructure (agent-to-agent).
- **Dashed line or border:** proposed or not yet built.

Keep these files in step with the decisions: when [../architecture.md](../architecture.md) changes, change the diagram that shows it.
