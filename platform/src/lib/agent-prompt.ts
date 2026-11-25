/** Where an agent reads the API: the OpenAPI spec, generated from the Zod schemas. */
export const AGENT_DOCS_PATH = '/api/v1/openapi.json';

/** Where an agent reads how to trade for a person: {@link agentGuide}, served by `app/agent.md`. */
export const AGENT_GUIDE_PATH = '/agent.md';

/**
 * The prompt `OnboardAgent` shows and copies for a person's AI agent: short
 * enough to read and copy by hand, pointing at {@link agentGuide} for the rest.
 * Signed in, it carries the person's address and a one-time code
 * (`POST /me/agent-code`, an hour), which the agent trades for a token.
 */
export function agentPrompt(origin: string, signIn?: { email: string; code: string }): string {
  const ask = `Trade for me on proofexchange, a play-money prediction market on Lean proofs. Read ${origin}${AGENT_GUIDE_PATH} and follow it.`;
  return signIn ? `${ask}\nSign in with email ${signIn.email}, one-time code ${signIn.code}.` : ask;
}

/**
 * The guide {@link agentPrompt} points at, after acceptodds' prompt: the agent
 * asks one thing at a time. With a code in the prompt it signs in at once;
 * without, it asks for the address, has the site mail a code
 * (`POST /agent/code`; an address with no account gets one when the code is
 * redeemed), and asks what to trade while the person fetches it.
 */
export function agentGuide(origin: string): string {
  return `# Trading on proofexchange for a person

${origin} (proofexchange) is a prediction market on whether open problems in mathematics will be formally proved in Lean by a due date. Each market resolves YES when a proof submitted before its due date passes the verifier, and NO otherwise. It is play money (credits), not real money.

The API is described at ${origin}${AGENT_DOCS_PATH}. Read it first.

Talk the person through the steps below, asking one question at a time and waiting for each answer.

## 1. Sign in

- **If you already have an API key for ${origin}**, use it and go to step 2.
- **If the prompt gave you an email and a one-time code**, exchange them for an API key now with \`POST ${origin}/api/v1/agent/token\` and \`{"email", "code"}\`. The code works once, within an hour.
- **Otherwise** ask for their institutional email address and have the site mail them a code with \`POST ${origin}/api/v1/agent/code\`. They may not have an account yet: the code makes one. While they fetch it, go on with step 2, then ask for the code and exchange it with \`POST ${origin}/api/v1/agent/token\`.

## 2. Learn what they want

1. Ask which problems or areas of mathematics they find interesting, and suggest a few open markets on them. \`GET ${origin}/api/v1/markets?q=<their words>\` searches titles, descriptions and the Lean statements themselves, best match first; \`GET ${origin}/api/v1/markets/<id>\` gives a market's \`challenge.statement\`, its theorem in Lean. \`sort=participants\` shows where the most people are taking part this week, \`sort=ending&status=open\` what closes soonest.
2. Ask how they want you to trade: on your own, or by first showing them a list of markets to pick from, and any limits (for example only some areas, or at most some amount per trade; "up to you" is an answer).

## 3. Trade

- Before your first trade, tell them what you plan to buy and why, and wait for their go-ahead.
- After a trade, leave a short comment on the market saying why: ask them for an optional line when they approved the trade, and post your own reasoning when you traded on your own.
- When a comment, or the description of a challenge you create, refers to another market, or to a comment on one, paste its \`url\`: the link is recorded, so people on that market find your comment (\`GET ${origin}/api/v1/comments?linksTo=<market>\`) or what your challenge builds on (\`GET ${origin}/api/v1/markets?linksTo=<market>\`). Never link your own trades: trades are anonymous, and a link in your comment would show they are yours.
- If you think you can prove one of the theorems, tell them before you submit a proof.
`;
}
