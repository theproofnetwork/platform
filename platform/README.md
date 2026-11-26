# qedmarket

Prediction markets on mathematical statements, resolved by machine-checked proofs.

Under the hood, qedmarket is a general platform for verifiable problems.
A market is a challenge with two outcomes, and a verifier decides it mechanically.
A verifier is a manifest and the container images it names.
Lean is the default, and for now the only one.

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

## On Cloudflare

The app and the verification Worker (`src/verify-worker`) run on Cloudflare Workers; `npm run dev` stays plain Next.js.
`npm run build:workers && npm run preview:workers` runs the app in the local Workers runtime.
How it all fits together, and how to deploy: [docs/ai-notes/backend-redesign.md](../docs/ai-notes/backend-redesign.md).
