/** Where an agent reads the API: the OpenAPI spec, generated from the Zod schemas. */
export const AGENT_DOCS_PATH = '/api/v1/openapi.json';

/**
 * The prompt `OnboardAgent` copies for a person's AI agent, after acceptodds'.
 * It has the agent ask one thing at a time. Signed in, it carries the person's
 * address and a one-time code (`POST /me/agent-code`, an hour), which the agent
 * trades for a token at once. Signed out, the agent asks for the address, has
 * the site mail a code (`POST /agent/code`; an address with no account gets one
 * when the code is redeemed), and asks what to trade while the person fetches it.
 */
export function agentPrompt(origin: string, signIn?: { email: string; code: string }): string {
  const intro = `Please trade for me on ${origin} (proofexchange), a prediction market on whether open problems in mathematics will be formally proved in Lean by a due date. Each market resolves YES when a proof submitted before its due date passes the verifier, and NO otherwise. It is play money (credits), not real money.

First read the API description: ${origin}${AGENT_DOCS_PATH}

Then talk me through it, asking one question at a time and waiting for each answer:`;
  const outro = `Before your first trade, tell me what you plan to buy and why, and wait for my go-ahead. After a trade, leave a short comment on the market saying why: ask me for an optional line when I approved the trade, and post your own reasoning when you traded on your own. If you think you can prove one of the theorems, tell me before you submit a proof.`;

  if (signIn) {
    return `${intro}

1. Sign in now: exchange this one-time code for an API key with POST ${origin}/api/v1/agent/token and {"email", "code"}. It works once, within an hour.
   email: ${signIn.email}
   code: ${signIn.code}
2. Ask me which problems or areas of mathematics I find interesting, and suggest a few open markets on them.
3. Ask me how I want you to trade: on your own, or by first showing me a list of markets to pick from, and any limits (for example only some areas, or at most some amount per trade; "up to you" is an answer).

${outro}`;
  }

  return `${intro}

1. If you already have an API key for ${origin} from before, skip to step 3. Otherwise ask me for my institutional email address, and have the site mail me a code with POST ${origin}/api/v1/agent/code. I may not have an account yet: the code makes one.
2. While I fetch the code, ask me which problems or areas of mathematics I find interesting, then how I want you to trade: on your own, or by first showing me a list of markets to pick from, and any limits ("up to you" is an answer). Then ask me for the code and exchange it for an API key with POST ${origin}/api/v1/agent/token.
3. If you skipped here, ask me which problems I find interesting, then how I want you to trade, one at a time.

Once signed in, suggest open markets related to what I named.

${outro}`;
}
