# qedmarket

Prediction markets on mathematical statements, resolved by machine-checked proofs.

Under the hood, qedmarket is a general platform for verifiable problems.
A market is a problem statement with two outcomes, and a resolver decides it mechanically.
A resolver is a Docker image.
Lean is the default resolver, and for now the only one.

- `PLAN.md`: what qedmarket is, and what is decided and still open.
- `ARCHITECTURE.md`: how it is built and deployed.
- `AGENTS.md`: commands and invariants for anyone, human or agent, working on the code.

## Development

```sh
docker compose -f docker-compose.dev.yml up -d --wait
cp .env.example .env   # set BETTER_AUTH_SECRET
npm install
npm run db:migrate
npm run dev
```

The API lives under `/api/v1`.
The web UI is one client of it.
