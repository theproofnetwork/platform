/**
 * Staging's data (issue #182): real statements checked by the real verifier, with made-up traders around them.
 *
 *   npm run db:seed-staging -- clear     [--write]   removes what the dev seed made up
 *   npm run db:seed-staging -- markets   [--write]   asks for the markets below; nodes check their challenges
 *   npm run db:seed-staging -- activity  [--write]   trades, follows, comments and tags on those that opened
 *
 * Without `--write`, `clear` and `activity` run in a transaction that is rolled back and print what they did;
 * `markets` only says what it would ask for.
 *
 * The dev seed (`seed.ts`) is for a database no node serves: its verifiers run a stand-in image that doesn't exist
 * and its statements live in a repository that doesn't exist, so on staging nothing on them could take a submission.
 * Here the statements are entries of theproofnetwork/open-problems (#170), at a commit whose Mathlib the official
 * verifier has already compiled on staging, and the verifier is the site's official one, so every market takes real
 * proofs. Nothing is decided by hand: no made-up submissions or verdicts.
 *
 * `clear` keeps everything that isn't the dev seed's: the verification backend (nodes, archives, image copies), the
 * registered verifiers and what was opened on them, and every account with a sign-in. It removes the verifiers that
 * run the stand-in, everything on them, and the made-up accounts nothing kept refers to.
 *
 * `markets` asks for markets as the API does (`POST /markets` with a new challenge): the repository is copied by a
 * fetch node, the challenge is checked by the verifier on a compute node, and the web Worker opens the market once the
 * check passes. That takes from minutes to an hour, so `activity` is a separate step: run it once they opened. Both
 * may be run again; they only add what is missing.
 *
 * Needs the staging database (`DATABASE_URL`), `SNAPSHOT_STORE=queue` and `BETTER_AUTH_URL=https://staging.qedmarket.com`
 * (for the links in comments). Refuses to run with NODE_ENV=production.
 */
import 'dotenv/config';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb, getPool, type Database } from '@/db';
import {
  accounts,
  challenges,
  comments,
  follows,
  markets,
  orders,
  outcomes,
  pendingMarkets,
  verifiers,
  type Account,
  type Challenge,
  type Verifier,
} from '@/db/schema';
import { unitsToMicro } from '@/lib/money';
import { normalizeTags } from '@/lib/tags';
import { createAccount } from '@/server/accounts';
import { ApiError } from '@/server/api/errors';
import { createChallenge, verifierState } from '@/server/challenges';
import { postComment, react } from '@/server/comments';
import { REACTIONS } from '@/lib/reactions';
import { requireChecked } from '@/server/compute/challenge';
import { trade } from '@/server/engine';
import { follow } from '@/server/follows';
import type { Db } from '@/server/ledger';
import { askForMarket } from '@/server/pending-markets';
import { setProblemTags } from '@/server/problems';
import { BOTS, COMMENTS, PEOPLE, REPLIES } from './seed-data';

const DAY = 86_400_000;
const REPO_URL = 'https://github.com/theproofnetwork/open-problems';
/**
 * The commit of open-problems the challenges are pinned to: the one whose Erdős #61 was checked on staging first, so
 * its Mathlib (85e3a25) and support library are compiled already and shared. A newer commit works too, but compiles
 * the support library again.
 */
export const COMMIT = '675b069b6689b66eed83ad2fb0c42a235589b307';

export interface StagingStatement {
  /** The entry of open-problems' `index.json`. */
  module: string;
  theorem: string;
  title: string;
  /** Ours, before the entry's provenance. */
  summary: string;
  tags: string[];
  /** Due dates, in days from now. */
  dueInDays: number[];
  /** How the crowd leans: the chance a made-up trade buys YES. */
  yesLean: number;
}

export const STATEMENTS: StagingStatement[] = [
  {
    module: 'FormalConjectures.Wikipedia.CollatzConjecture',
    theorem: 'CollatzConjecture.collatz_conjecture',
    title: 'The Collatz conjecture',
    summary:
      'For every $n \\ge 1$, iterating $n \\mapsto n/2$ (even) and $n \\mapsto 3n+1$ (odd) eventually reaches $1$.',
    tags: ['open problem', 'number theory', 'dynamics'],
    dueInDays: [365, 3 * 365, 5 * 365],
    yesLean: 0.25,
  },
  {
    module: 'FormalConjectures.Wikipedia.TwinPrimes',
    theorem: 'TwinPrimes.twin_primes',
    title: 'Infinitely many twin primes',
    summary: 'There are infinitely many primes $p$ such that $p + 2$ is also prime.',
    tags: ['open problem', 'number theory', 'primes', 'landau problem'],
    dueInDays: [2 * 365],
    yesLean: 0.3,
  },
  {
    module: 'FormalConjectures.ErdosProblems.Erdos242',
    theorem: 'Erdos242.erdos_242',
    title: 'The Erdős–Straus conjecture',
    summary:
      'For every integer $n > 2$ there are integers $1 \\le x < y < z$ with $\\frac{4}{n} = \\frac1x + \\frac1y + \\frac1z$.',
    tags: ['open problem', 'number theory', 'erdős problem'],
    dueInDays: [30, 540],
    yesLean: 0.35,
  },
  {
    module: 'FormalConjectures.Wikipedia.GoldbachConjecture',
    theorem: 'GoldbachConjecture.goldbach',
    title: 'Goldbach’s conjecture',
    summary: 'Every even number greater than $2$ is the sum of two primes.',
    tags: ['open problem', 'number theory', 'primes', 'landau problem'],
    dueInDays: [365],
    yesLean: 0.2,
  },
  {
    module: 'FormalConjectures.Wikipedia.LegendreConjecture',
    theorem: 'LegendreConjecture.legendre_conjecture',
    title: 'Legendre’s conjecture',
    summary: 'There is a prime between $n^2$ and $(n+1)^2$ for every positive integer $n$.',
    tags: ['open problem', 'number theory', 'primes', 'landau problem'],
    dueInDays: [2 * 365],
    yesLean: 0.2,
  },
  {
    module: 'FormalConjectures.Wikipedia.LonelyRunnerConjecture',
    theorem: 'LonelyRunnerConjecture.lonely_runner_conjecture',
    title: 'The lonely runner conjecture',
    summary:
      'Runners with distinct constant speeds on a circular track of length $1$: each one is, at some time, at distance at least $1/n$ from all the $n - 1$ others.',
    tags: ['open problem', 'combinatorics', 'number theory'],
    dueInDays: [200],
    yesLean: 0.4,
  },
  {
    module: 'FormalConjectures.Wikipedia.PerfectNumbers',
    theorem: 'PerfectNumbers.odd_perfect_number_conjecture',
    title: 'There are no odd perfect numbers',
    summary: 'No odd number equals the sum of its proper divisors.',
    tags: ['open problem', 'number theory'],
    dueInDays: [3 * 365],
    yesLean: 0.15,
  },
  {
    module: 'FormalConjectures.Wikipedia.UnionClosed',
    theorem: 'UnionClosed.union_closed',
    title: 'The union-closed sets conjecture',
    summary:
      'In every finite family of sets closed under unions, other than the family holding only the empty set, some element is in at least half of the sets.',
    tags: ['open problem', 'combinatorics'],
    dueInDays: [365],
    yesLean: 0.35,
  },
  {
    module: 'Prove2Me.Theorems.Thm_HadwigerConj_hadwiger_conjecture',
    theorem: 'HadwigerConj.hadwiger_conjecture',
    title: 'Hadwiger’s conjecture',
    summary: 'Every graph with no $K_t$ minor can be properly coloured with $t - 1$ colours.',
    tags: ['open problem', 'graph theory'],
    dueInDays: [2 * 365],
    yesLean: 0.1,
  },
  {
    module: 'FormalConjectures.Wikipedia.BrocardConjecture',
    theorem: 'Brocard.brocard_conjecture',
    title: 'Brocard’s conjecture',
    summary: 'There are at least four primes between the squares of two consecutive primes greater than $2$.',
    tags: ['open problem', 'number theory', 'primes'],
    dueInDays: [365],
    yesLean: 0.25,
  },
];

/** What open-problems' `index.json` says about an entry, as far as the description needs it. */
export interface IndexEntry {
  module: string;
  theorem: string;
  docstring?: string | null;
  question?: string | null;
  license: string;
  source: { name: string; url: string; commit?: string; id?: string };
}

/**
 * A challenge's description: our summary, then where the statement comes from and under which licence, as
 * open-problems' `create_markets.py` writes it.
 */
export function describe(statement: StagingStatement, entry: IndexEntry): string {
  const parts = [statement.summary];
  if (entry.question === 'yes_no') {
    parts.push(
      'The source asks this as a yes-or-no question; the statement is one of the two answers, and it may be false. A market on it never resolves YES if it is.',
    );
  }
  const src = entry.source;
  if (src.name === 'formal-conjectures') {
    parts.push(
      `Statement from [google-deepmind/formal-conjectures](${src.url}) at commit \`${(src.commit ?? '').slice(0, 12)}\`, licensed ${entry.license}; ported to Lean v4.34.0-rc2 / Mathlib 85e3a25 in [open-problems](${REPO_URL}).`,
    );
  } else {
    parts.push(
      `Statement from [Prove2Me](${src.url}) (theorem \`${src.id ?? entry.theorem}\`), licensed ${entry.license}; copied into [open-problems](${REPO_URL}).`,
    );
  }
  parts.push('Whether the Lean statement says what the title says is for traders to judge: read it before trading.');
  return parts.join('\n\n');
}

// -- deterministic randomness ----------------------------------------------------

let state = 0x57a6e;
function random(): number {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}
const between = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];

// -- clear -----------------------------------------------------------------------

/**
 * Removes the dev seed's made-up data: the verifiers that run the stand-in image (`scripts/stand-in.ts`), every
 * challenge, problem, market and submission on them, their runs, and the accounts without a sign-in that nothing kept
 * refers to. Accounts that stay keep their balances: their ledger rows stay, without the market or transfer.
 * Returns how many rows of each it removed.
 */
export async function clearMadeUp(database: Db): Promise<Record<string, number>> {
  // One transaction (or a savepoint in the caller's): the lists below are temporary tables dropped at its end.
  return database.transaction((tx) => clearIn(tx as unknown as Db));
}

async function clearIn(tx: Db): Promise<Record<string, number>> {
  const n: Record<string, number> = {};
  const run = async (label: string, query: ReturnType<typeof sql>) => {
    const res = await tx.execute(query);
    n[label] = (n[label] ?? 0) + (res.rowCount ?? 0);
  };
  await tx.execute(sql`create temp table doomed_verifiers on commit drop as
    select id from verifiers where manifest->>'name' = 'stand_in'`);
  await tx.execute(sql`create temp table doomed_markets on commit drop as
    select id, problem_id, maker_account_id from markets where verifier_id in (select id from doomed_verifiers)`);
  await tx.execute(sql`create temp table doomed_submissions on commit drop as
    select id from submissions where verifier_id in (select id from doomed_verifiers)`);
  // A problem goes with its last market.
  await tx.execute(sql`create temp table doomed_problems on commit drop as
    select p.id from problems p
     where exists (select 1 from doomed_markets d where d.problem_id = p.id)
       and not exists (select 1 from markets m where m.problem_id = p.id and m.id not in (select id from doomed_markets))
       and not exists (select 1 from pending_markets pm where pm.problem_id = p.id
                        and pm.verifier_id not in (select id from doomed_verifiers))`);

  await run(
    'market holds',
    sql`delete from market_holds where market_id in (select id from doomed_markets)
    or submission_id in (select id from doomed_submissions)`,
  );
  await run(
    'market admin events',
    sql`delete from market_admin_events where market_id in (select id from doomed_markets)`,
  );
  await run('pending markets', sql`delete from pending_markets where verifier_id in (select id from doomed_verifiers)`);
  await run(
    'evidence',
    sql`delete from verification_evidence where submission_id in (select id from doomed_submissions)`,
  );
  await run('submissions', sql`delete from submissions where id in (select id from doomed_submissions)`);
  // Orders, outcomes, positions and mails go with them; ledger rows lose their market.
  await run('markets', sql`delete from markets where id in (select id from doomed_markets)`);
  // Comments, follows, links and participants go with them.
  await run('problems', sql`delete from problems where id in (select id from doomed_problems)`);
  // Links and search rows go with them.
  await run('challenges', sql`delete from challenges where verifier_id in (select id from doomed_verifiers)`);
  await run('verifiers', sql`delete from verifiers where id in (select id from doomed_verifiers)`);

  // The stand-in's runs: their submissions are gone, and no node could have run them.
  await tx.execute(sql`create temp table doomed_runs on commit drop as
    select id from verify.runs where payload->'manifest'->>'name' = 'stand_in'`);
  await run('runs', sql`delete from verify.steps where run_id in (select id from doomed_runs)`);
  await tx.execute(sql`delete from verify.outbox where run_id in (select id from doomed_runs)`);
  await tx.execute(sql`delete from verify.results where run_id in (select id from doomed_runs)`);
  await tx.execute(sql`delete from verify.run_fetches where run_id in (select id from doomed_runs)`);
  await tx.execute(sql`delete from verify.jobs where run_id in (select id from doomed_runs)`);
  n.runs = (await tx.execute(sql`delete from verify.runs where id in (select id from doomed_runs)`)).rowCount ?? 0;
  await run('image copies', sql`delete from verify.images where name like 'ghcr.io/example/%'`);

  // Made-up accounts and the market makers of the markets above: no sign-in, not the platform's, and nothing that
  // stays refers to them.
  await tx.execute(sql`create temp table doomed_accounts on commit drop as
    select a.id from accounts a
     where a.user_id is null and not a.is_platform
       and not exists (select 1 from markets m where a.id in (m.created_by, m.maker_account_id))
       and not exists (select 1 from orders o where o.account_id = a.id)
       and not exists (select 1 from positions p where p.account_id = a.id and p.shares_micro <> 0)
       and not exists (select 1 from challenges c where c.created_by = a.id)
       and not exists (select 1 from problems p where p.created_by = a.id)
       and not exists (select 1 from submissions s where s.account_id = a.id)
       and not exists (select 1 from verifiers v where v.created_by = a.id)
       and not exists (select 1 from pending_markets pm where pm.created_by = a.id)
       and not exists (select 1 from terms_acceptances t where t.account_id = a.id)`);
  await tx.execute(sql`update accounts set banned_by = null where banned_by in (select id from doomed_accounts)`);
  await tx.execute(sql`update markets set paused_by = null where paused_by in (select id from doomed_accounts)`);
  await tx.execute(sql`update markets set voided_by = null where voided_by in (select id from doomed_accounts)`);
  await tx.execute(
    sql`update market_admin_events set actor_id = null where actor_id in (select id from doomed_accounts)`,
  );
  await tx.execute(
    sql`update account_ban_events set actor_id = null where actor_id in (select id from doomed_accounts)`,
  );
  await run('comments', sql`delete from comments where account_id in (select id from doomed_accounts)`);
  await tx.execute(sql`delete from account_ban_events where account_id in (select id from doomed_accounts)`);
  // An account that stays keeps its half of a transfer, without the transfer.
  await tx.execute(sql`create temp table doomed_transfers on commit drop as
    select id from transfers where from_account_id in (select id from doomed_accounts)
                                or to_account_id in (select id from doomed_accounts)`);
  await tx.execute(sql`update ledger_entries set transfer_id = null where transfer_id in (select id from doomed_transfers)
    and account_id not in (select id from doomed_accounts)`);
  await tx.execute(sql`delete from ledger_entries where account_id in (select id from doomed_accounts)`);
  await run('transfers', sql`delete from transfers where id in (select id from doomed_transfers)`);
  await tx.execute(sql`delete from verify.usage_entries where account_id in (select id from doomed_accounts)`);
  await tx.execute(sql`delete from verify.wallets where account_id in (select id from doomed_accounts)`);
  // Positions, follows, reactions, mentions and participants go with them.
  await run('accounts', sql`delete from accounts where id in (select id from doomed_accounts)`);
  return n;
}

// -- markets ---------------------------------------------------------------------

async function officialVerifier(db: Db): Promise<Verifier> {
  const rows = await db
    .select()
    .from(verifiers)
    .where(and(eq(verifiers.official, true), isNull(verifiers.blockedReason)));
  const ready: Verifier[] = [];
  for (const v of rows) if ((await verifierState(v, db)).state === 'ready') ready.push(v);
  if (ready.length !== 1) throw new Error(`expected one official verifier that is ready, found ${ready.length}`);
  return ready[0];
}

async function readIndex(): Promise<Map<string, IndexEntry>> {
  const url = `https://raw.githubusercontent.com/theproofnetwork/open-problems/${COMMIT}/index.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const index = (await res.json()) as { entries: IndexEntry[] };
  return new Map(index.entries.map((e) => [`${e.module} ${e.theorem}`, e]));
}

/** The made-up traders, created when missing. */
async function traders(db: Db): Promise<{ people: Account[]; all: Account[] }> {
  const get = async (handle: string, displayName: string, isBot: boolean) => {
    const [found] = await db.select().from(accounts).where(eq(accounts.handle, handle));
    if (found) return found;
    return createAccount({ handle, displayName, isBot, grantMicro: isBot ? unitsToMicro(5000) : undefined }, db);
  };
  const people: Account[] = [];
  for (const [handle, name] of PEOPLE) people.push(await get(handle, name, false));
  const bots: Account[] = [];
  for (const [handle, name] of BOTS) bots.push(await get(handle, name, true));
  return { people, all: [...people, ...bots] };
}

/**
 * Not in a transaction: the repository is copied by a fetch node, outside it. Without `write` it only checks that
 * every statement is in the index and says who would open what.
 */
async function askForMarkets(db: Db, write: boolean): Promise<string[]> {
  const log: string[] = [];
  const verifier = await officialVerifier(db);
  log.push(`verifier: ${verifier.slug}`);
  const index = await readIndex();
  const people = write ? (await traders(db)).people : null;
  for (const [i, statement] of STATEMENTS.entries()) {
    const entry = index.get(`${statement.module} ${statement.theorem}`);
    if (!entry) throw new Error(`${statement.theorem} is not in open-problems' index at ${COMMIT}`);
    if (!people) {
      log.push(
        `${statement.title} (${statement.theorem}): due in ${statement.dueInDays.join(', ')} days, by ${PEOPLE[i % PEOPLE.length][0]}`,
      );
      continue;
    }
    // One person opens a problem's markets and pays for its check, as on the website.
    const creator = people[i % people.length];
    const input = {
      title: statement.title,
      description: describe(statement, entry),
      verifierId: verifier.id,
      locator: {
        git: { repoUrl: REPO_URL, commit: COMMIT },
        params: { module: statement.module, theorem: statement.theorem },
      },
      createdBy: creator.id,
    };
    let made: Awaited<ReturnType<typeof createChallenge>> | null = null;
    // A fetch node may first have to start: the copy is asked for again until it is there (it is asked for once).
    for (let attempt = 1; !made; attempt++) {
      try {
        made = await createChallenge(input, db);
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'snapshots_busy' && attempt < 10)) throw err;
        console.log(`  ${statement.theorem}: still being copied`);
      }
    }
    log.push(`${made.created ? 'new' : 'have'} challenge ${made.challenge.slug}`);
    console.log(log.at(-1));
    for (const days of statement.dueInDays) {
      log.push(`  ${await askForOne(db, made.challenge, verifier, creator, days)}`);
      console.log(log.at(-1));
    }
  }
  return log;
}

/** A market on the challenge due in about `days`, unless one is open or asked for already. */
async function askForOne(db: Db, challenge: Challenge, verifier: Verifier, creator: Account, days: number) {
  const pending = await db
    .select({ dueAt: pendingMarkets.dueAt })
    .from(pendingMarkets)
    .where(and(eq(pendingMarkets.challengeId, challenge.id), inArray(pendingMarkets.status, ['checking', 'opened'])));
  const open = await db.select({ dueAt: markets.dueAt }).from(markets).where(eq(markets.challengeId, challenge.id));
  // Within a week of the wanted date counts as the same market, so running it again a day later adds nothing.
  const want = Date.now() + days * DAY;
  if ([...pending, ...open].some((m) => Math.abs(m.dueAt.getTime() - want) < 7 * DAY))
    return `due in ${days} d: have it`;
  // Due at the end of a UTC day, as a date picked on the website.
  const dueAt = new Date(new Date(want).toISOString().slice(0, 10) + 'T23:59:59Z');
  try {
    await requireChecked(challenge, verifier, creator.id, db);
  } catch (err) {
    if (!(err instanceof ApiError && err.code === 'challenge_being_checked')) {
      return `due ${dueAt.toISOString().slice(0, 10)}: not asked, ${err instanceof Error ? err.message : err}`;
    }
  }
  const row = await askForMarket({ creatorId: creator.id, challenge, verifier, dueAt }, db);
  return `due ${dueAt.toISOString().slice(0, 10)}: ${row.status === 'checking' ? 'asked, being checked' : row.status}`;
}

// -- activity ----------------------------------------------------------------------

async function addActivity(db: Db): Promise<string[]> {
  const log: string[] = [];
  const { all } = await traders(db);
  const ours = new Set(all.map((a) => a.id));
  const leanOf = new Map(STATEMENTS.map((s) => [`${s.module} ${s.theorem}`, s]));
  const rows = await db
    .select({ market: markets, challenge: challenges })
    .from(markets)
    .innerJoin(challenges, eq(challenges.id, markets.challengeId))
    .where(and(eq(challenges.repoUrl, REPO_URL), eq(challenges.commit, COMMIT), eq(markets.status, 'open')));
  // The comment functions take the database type; a transaction works the same.
  const asDb = db as unknown as Database;
  const problemsDone = new Set<string>();
  for (const { market, challenge } of rows) {
    const params = challenge.params as { module: string; theorem: string };
    const statement = leanOf.get(`${params.module} ${params.theorem}`);
    if (!statement) continue;
    const [traded] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(orders)
      .where(and(eq(orders.marketId, market.id), inArray(orders.accountId, [...ours])));
    if (traded.n > 0) {
      log.push(`${market.slug}: traded already`);
      continue;
    }
    const sides = await db.select().from(outcomes).where(eq(outcomes.marketId, market.id));
    const yes = sides.find((o) => o.label === 'yes')!.id;
    const no = sides.find((o) => o.label === 'no')!.id;
    // A later due date gives a proof more time: the crowd leans further towards YES.
    const years = (market.dueAt.getTime() - Date.now()) / (365 * DAY);
    const lean = Math.min(0.9, statement.yesLean + 0.05 * Math.max(0, years - 1));
    let count = 0;
    for (let i = between(12, 30); i > 0; i--) {
      try {
        await trade(
          pick(all).id,
          market.id,
          random() < lean ? yes : no,
          unitsToMicro(between(2, 40)),
          unitsToMicro(1000),
          null,
          db,
          random() < 0.3 ? 'api' : 'web',
        );
        count++;
      } catch {
        // Out of money, for instance: skip it, as a trader would.
      }
    }
    log.push(`${market.slug}: ${count} trades`);
    if (problemsDone.has(market.problemId)) continue;
    problemsDone.add(market.problemId);
    const tags = normalizeTags(statement.tags);
    if ('tags' in tags) await setProblemTags(market.problemId, tags.tags, db);
    const [commented] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(comments)
      .where(eq(comments.problemId, market.problemId));
    if (commented.n === 0) {
      for (let i = between(2, 4); i > 0; i--) {
        const top = await postComment(
          { problemId: market.problemId, accountId: pick(all).id, body: pick(COMMENTS) },
          asDb,
        );
        for (const trader of all) {
          if (random() < 0.25) {
            const emoji = REACTIONS[Math.min(REACTIONS.length - 1, Math.floor(random() * random() * REACTIONS.length))];
            await react({ commentId: top.id, accountId: trader.id, emoji }, asDb);
          }
        }
        if (random() < 0.5) {
          await postComment(
            { problemId: market.problemId, accountId: pick(all).id, body: pick(REPLIES), parentId: top.id },
            asDb,
          );
        }
      }
    }
    for (const trader of all) if (random() < 0.2) await follow(trader.id, market.problemId, db);
  }
  const [followed] = await db.select({ n: sql<number>`count(*)::int` }).from(follows);
  const [waiting] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(pendingMarkets)
    .innerJoin(challenges, eq(challenges.id, pendingMarkets.challengeId))
    .where(and(eq(challenges.repoUrl, REPO_URL), eq(pendingMarkets.status, 'checking')));
  log.push(`${followed.n} follows in all; ${waiting.n} markets still waiting for their check`);
  return log;
}

// -- main ----------------------------------------------------------------------------

/** Rolled back unless `--write`. */
class DryRun extends Error {}

async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('NODE_ENV is production: this is for staging');
  const step = process.argv[2];
  const write = process.argv.includes('--write');
  const steps: Record<string, (tx: Db) => Promise<unknown>> = { clear: clearMadeUp, activity: addActivity };
  if (step !== 'markets' && !steps[step])
    throw new Error('usage: npm run db:seed-staging -- clear|markets|activity [--write]');
  if (step === 'markets' && write && process.env.SNAPSHOT_STORE !== 'queue') {
    throw new Error('set SNAPSHOT_STORE=queue: the challenges are copied by a fetch node');
  }
  const db = getDb();
  let result: unknown;
  if (step === 'markets') {
    result = await askForMarkets(db, write);
  } else {
    try {
      await db.transaction(async (tx) => {
        result = await steps[step](tx as unknown as Db);
        if (!write) throw new DryRun();
      });
    } catch (err) {
      if (!(err instanceof DryRun)) throw err;
    }
  }
  // `markets` printed its lines as it went.
  if (step !== 'markets' || !write) console.log(Array.isArray(result) ? result.join('\n') : result);
  console.log(write ? 'written' : 'dry run, rolled back: add --write to keep it');
}

if (process.argv[1]?.endsWith('seed-staging.ts')) {
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => getPool().end());
}
