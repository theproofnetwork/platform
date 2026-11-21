# AgentReady checklist

Maintained by the AI. Tobias's goal (2026-11-21): max out [AgentReady](https://www.agentready.org/), the open standard for agent readiness. Version [v2.0](https://github.com/agentready-org/standard/blob/main/spec/spec.md), October 2026.

- **Plan:** meet every MUST and SHOULD, plus every MAY that fits a play-money market. Ship no empty surfaces; the standard itself warns against inventing tools to chase a score.
- **Status:** nothing is built yet, so this file says where each requirement is covered. "Gap" means no spec or architecture decision covers it yet.

| ID | Level | Requirement | How we meet it | Covered by |
|---|---|---|---|---|
| FIND-01 | MUST | Don't block agents in `robots.txt` or bot protection | `User-agent: *` allow all. No Cloudflare challenge pages. Throttle with 429. | architecture |
| FIND-02 | SHOULD | First-party docs page as the citable answer | Docs: how markets resolve, trading, proving, API/MCP | **gap**: no docs spec |
| FIND-03 | SHOULD | `sitemap.xml`, referenced from `robots.txt` | All markets, profiles and docs pages | architecture |
| FIND-04 | MAY | AI Catalog at `/.well-known/ai-catalog.json`, linked from the homepage head | Lists MCP, OpenAPI, skill, docs, `llms.txt` | architecture |
| READ-01 | MUST | Answer in the initial HTML (server-rendered) | All pages server-rendered; no client-only pages | architecture |
| READ-02 | MUST | Real status codes; 429 with `Retry-After` | 404 for missing paths, 429 + `Retry-After` for rate limits | F-002-AC6 (+ architecture) |
| READ-03 | SHOULD | Homepage as raw HTML linking to docs, product, pricing | Homepage links to markets, docs, the costs page | **gap**: no homepage spec |
| READ-04 | SHOULD | Docs answer the tasks users bring to agents | "Make money", "trade", "prove", "create a market" guides | **gap**: no docs spec |
| READ-05 | SHOULD | Fenced, language-tagged code | Docs style rule | architecture |
| READ-06 | SHOULD | Discovery files linked from the footer and `<link rel="alternate">` | Footer + head links | architecture |
| READ-07 | SHOULD | `llms.txt` | Yes | F-002 |
| READ-08 | SHOULD | JSON-LD on key pages; key facts also as visible text | Homepage, markets, docs | architecture |
| READ-09 | MAY | Markdown mirror of each page | Every page also served as markdown | architecture |
| READ-11 | SHOULD | Pricing as text on a first-party page | "Costs and limits" page: play money, starting budget, verification tiers and deposits, rate limits | **gap**: no spec |
| ACT-01 | SHOULD | Auth an agent can finish: self-serve keys with documented scopes, OAuth metadata under `/.well-known` | API tokens with money limit (F-001); OAuth for MCP (F-002); RFC 8414 metadata | F-001, F-002 (+ architecture) |
| ACT-02 | SHOULD | OpenAPI with operation IDs, typed errors, `/v1/`, documented rate limits | Yes | F-002 (+ architecture) |
| ACT-03 | SHOULD | MCP over Streamable HTTP at `/mcp`; product MCP behind OAuth with `/.well-known/oauth-protected-resource` | Yes. Public read tools work without login. | F-002 (+ architecture) |
| ACT-04 | MAY | MCP server card | Yes | architecture |
| ACT-05 | MAY | MCP Apps view (`ui://`) | Market and order-book view inside the chat | **gap**: needs a spec decision |
| ACT-06 | SHOULD | SDKs on npm and PyPI, plus a CLI | Generated from the OpenAPI description | **conflict**: F-002 puts client libraries out of scope |
| ACT-07 | SHOULD | WebMCP tools on pages agents operate | Trade, submit-proof and create-market pages | **gap**: needs a spec decision |
| ACT-08 | MAY | Agent payments (x402, MPP, …) | Not applicable while everything is play money | n/a |
| ACT-09 | MAY | NLWeb `/ask` endpoint + `ask` tool over MCP | Later, once market search exists | later |
| ACT-10 | MUST | An MCP server or a CLI | MCP server (and CLI) | F-002 |

## How we check it
- **Our own tests:** one automated test per row, so CI fails if a page loses its server-rendered content, `robots.txt` blocks something, `/mcp` disappears, and so on.
- **Public scanners, run after deploy:**
  - [is-agentic.com](https://is-agentic.com/docs) (`npx is-agentic <url>`)
  - [ora.ai](https://ora.ai/docs) (`npx ax audit <url>`)
  - [Mintlify score](https://www.mintlify.com/score) for the docs

  Their weights change independently of the standard, so they inform us but don't gate CI.
- **Real agents:** [AXIS](https://axis.run/scoring) (`npx @netlify/axis`) runs real coding agents through our API, MCP, CLI and skill. Use it in CI with a "make money in the sandbox" task and a baseline score.
