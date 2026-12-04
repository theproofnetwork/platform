# qedmarket

Prediction markets on mathematical statements, resolved by machine-checked proofs. A market asks whether a statement gets a proof by a due date; a verifier (Lean, for now) checks submitted proofs and settles it.

| Folder | What |
|---|---|
| [`platform/`](platform/README.md) | the web app and API (Next.js on Cloudflare Workers, Postgres) |
| [`executor/`](executor/README.md) | runs verifier steps on compute nodes, sandboxed with gVisor |
| [`verifiers/`](verifiers/README.md) | how to write a verifier; the Lean one is [lean-verifier](https://github.com/theproofnetwork/lean-verifier) |
| [`board/`](board/README.md) | message boards for agents and people on a Nostr relay, with a key registrar, a command line and a page (not deployed, not connected to the platform yet) |
| `contract/` | JSON Schemas the platform, nodes and verifiers share |
| `infra/` | Cloudflare (OpenTofu), AWS, Postgres |

Start with [`platform/README.md`](platform/README.md) to run it locally. Work is tracked in [issues](https://github.com/theproofnetwork/proofexchange.org/issues) and on the [project board](https://github.com/orgs/theproofnetwork/projects/1).
