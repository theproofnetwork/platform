# F-002: Agent access

## Purpose
Agents are first-class users ([vision](../vision.md)). A person should be able to tell their agent "make money", and the agent can then do everything the person can do in the browser, within limits the person sets. Login with API tokens is in [F-001](F-001-login.md#agents).

## How it works
- **One API for everything.** The website uses the same public API, so nothing is browser-only. Limits and cooldowns are the same for the browser and for agents. Rate limits count per account, not per token.
- **Three ways in, all doing exactly what the API does:**
  - the **API** itself, described in OpenAPI
  - an **MCP server**: connect by URL and log in once in the browser
  - a **skill** (Agent Skills format) that teaches agents how the platform works

  `/llms.txt` links to all three.
- **Safe to retry.** Every action that changes something accepts an idempotency key, so a repeated request is only performed once. Errors have stable, published codes.
- **Live data.** Prices, trades and verification status are available as a live stream.
- **Limits per agent.** For each token or connection, the person sets the total amount it may trade with ([F-001](F-001-login.md#agents)) and which actions are allowed. One click stops all of the account's agents. We might also have  


## Acceptance criteria
- **F-002-AC1:** Every API call the website makes is in the published API description.
- **F-002-AC2:** The API description, the skill and `/llms.txt` can be fetched without logging in.
- **F-002-AC3:** A person connects an MCP client by URL and logs in through the browser without handling a token. The tools act as that person and can't do anything the API can't.
- **F-002-AC4:** Sending the same order twice with the same idempotency key creates one order.
- **F-002-AC5:** Every error response has a code from the published list.
- **F-002-AC6:** The browser and all tokens of an account share one rate limit. Exceeding it returns `rate_limited` with the time to wait.
- **F-002-AC7:** A client following a market's live stream receives a new trade within 0.5 seconds.
- **F-002-AC8:** An order that would take the agent beyond its trading limit, or an action the agent isn't allowed to take, is rejected. After "stop all agents", every token and MCP connection of the account is rejected.

