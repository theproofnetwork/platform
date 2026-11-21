# AgentReady checklist

Maintained by the AI. Measured against [AgentReady v2.0](https://github.com/agentready-org/standard/blob/main/spec/spec.md) (October 2026).

Since 2026-11-21, proofexchange is acceptodds plus Lean verification ([architecture.md](architecture.md)). This file shows where acceptodds (commit `ebd3033`) stands. Gaps are only closed if a spec asks for it; see row 10 of the acceptodds table in [spec-questions.md](spec-questions.md#acceptodds-alignment-2026-11-21).

| ID | Level | Requirement | acceptodds |
|---|---|---|---|
| FIND-01 | MUST | Don't block agents in `robots.txt` or bot protection | ✅ Public pages open to everyone. `/api/` is closed to crawlers except `openapi.json`. Cloudflare settings must not show challenge pages. |
| FIND-02 | SHOULD | First-party docs page as the citable answer | ✅ `/docs`, `/agent/start`, `/about` |
| FIND-03 | SHOULD | `sitemap.xml`, referenced from `robots.txt` | ✅ |
| FIND-04 | MAY | AI catalog at `/.well-known/ai-catalog.json` | ❌ |
| READ-01 | MUST | Answer in the initial HTML (server-rendered) | ✅ Next.js App Router |
| READ-02 | MUST | Real status codes; 429 with `Retry-After` | ✅ |
| READ-03 | SHOULD | Homepage as raw HTML linking docs, product, pricing | ✅ (check the pricing link) |
| READ-04 | SHOULD | Docs answer the tasks users bring to agents | ✅ `/agent/start` |
| READ-05 | SHOULD | Fenced, language-tagged code | check |
| READ-06 | SHOULD | Discovery files linked from visited pages | ✅ `/llms.txt` links `/agent/start` |
| READ-07 | SHOULD | `llms.txt` | ✅ |
| READ-08 | SHOULD | JSON-LD on key pages | ✅ market/paper pages; the homepage is to check |
| READ-09 | MAY | Markdown version of each page | ❌ |
| READ-11 | SHOULD | Pricing as text on a first-party page | check (play money; verification tiers would need explaining) |
| ACT-01 | SHOULD | Auth an agent can finish: self-serve keys with documented scopes | ✅ Agent sign-in by mailed code; scopes `read` / `trade` / `admin` |
| ACT-02 | SHOULD | OpenAPI with operation IDs, typed errors, versioning, documented rate limits | ✅ `/api/v1/openapi.json` |
| ACT-03 | SHOULD | MCP server at `/mcp` | ❌ |
| ACT-04 | MAY | MCP server card | ❌ |
| ACT-05 | MAY | MCP Apps view | ❌ |
| ACT-06 | SHOULD | SDKs (npm, PyPI) and a CLI | ❌ |
| ACT-07 | SHOULD | WebMCP tools on pages agents operate | ❌ |
| ACT-08 | MAY | Agent payments | n/a, play money |
| ACT-09 | MAY | NLWeb `/ask` | ❌ |
| ACT-10 | MUST | An MCP server or a CLI | ❌ **The only failed MUST.** The cheapest fix is a small CLI generated from the OpenAPI description. |

**How to check after deploy:**
- Public scanners: [is-agentic.com](https://is-agentic.com/docs) (`npx is-agentic <url>`) and [ora.ai](https://ora.ai/docs) (`npx ax audit <url>`).
- Real agents: [AXIS](https://axis.run/scoring) (`npx @netlify/axis`) runs coding agents against the API.
