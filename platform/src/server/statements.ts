import type { Statement } from '@/lib/statement';
import { challengeStatement } from './challenge-source';
import { highlightLean } from './highlight';
import { findChallenge, findVerifier } from './views';

/**
 * The Lean statement of each challenge, highlighted (`highlightLean`), by challenge id: what the problem page and
 * its Submit page show in their source box (#77, #78). A challenge whose file can't be read is left out.
 */
export async function highlightedStatements(challengeIds: Iterable<string>): Promise<Record<string, Statement>> {
  const out: Record<string, Statement> = {};
  for (const challengeId of new Set(challengeIds)) {
    const challenge = await findChallenge(challengeId);
    const verifier = challenge && (await findVerifier(challenge.verifierId));
    const statement = challenge && verifier ? await challengeStatement(challenge, verifier) : null;
    if (statement) out[challengeId] = { ...statement, tokens: await highlightLean(statement.code) };
  }
  return out;
}
