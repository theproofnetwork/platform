import { STATEMENT_MAX_LINES, type MarketStatement } from '@/lib/statement';
import { challengeImports, challengeStatement } from './challenge-source';
import { highlightLean, highlightStatement } from './highlight';
import { findChallenge, findVerifier } from './views';

/**
 * The Lean statement of each challenge, highlighted (`highlightLean`), by challenge id: what the problem page and
 * its Submit page show in their source box (#77, #78). A challenge whose file can't be read is left out.
 */
export async function highlightedStatements(challengeIds: Iterable<string>): Promise<Record<string, MarketStatement>> {
  const out: Record<string, MarketStatement> = {};
  for (const challengeId of new Set(challengeIds)) {
    const challenge = await findChallenge(challengeId);
    const verifier = challenge && (await findVerifier(challenge.verifierId));
    const display = verifier?.manifest.presentation?.challenge?.statement;
    if (display && challenge) {
      if (challenge.statement) {
        const lines = challenge.statement.split('\n');
        const code = lines.slice(0, STATEMENT_MAX_LINES).join('\n');
        out[challengeId] = {
          kind: 'verifier',
          label: display.label,
          code,
          truncated: lines.length > STATEMENT_MAX_LINES,
          location: challenge.statementLocation,
          tokens: await highlightStatement(code, display.language ?? 'text'),
        };
      }
      continue;
    }
    const statement = challenge && verifier ? await challengeStatement(challenge, verifier) : null;
    if (challenge && statement) {
      out[challengeId] = {
        ...statement,
        tokens: await highlightLean(statement.code),
        // The definitions it imports that the saved copy holds are linked in the box (#227).
        imports: await challengeImports(challenge),
      };
    }
  }
  return out;
}
