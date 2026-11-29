/**
 * #148: the submission and verifier pages say that verification uses qedmarket's own copy, and that their GitHub
 * links go to the original, which may have changed or been deleted since.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push() {}, refresh() {} }),
  usePathname: () => '/',
  notFound: () => {
    throw new Error('not found');
  },
}));
// Only passed submissions are public (#144): the page is read as the submitter.
const as = vi.hoisted(() => ({ viewer: null as { account: { id: string }; isAdmin: boolean } | null }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/server/auth', async (actual) => ({
  ...(await actual<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => as.viewer,
}));
import SubmissionPage from '@/app/submissions/[id]/page';
import VerifierPage from '@/app/verifiers/[slug]/page';
import { submissions, type Submission } from '@/db/schema';
import { closePool, db, makeChallenge, makeTrader, resetDatabase } from './helpers';

const COMMIT = 'abcdef0123456789abcdef0123456789abcdef01';
const BUNDLE = '5'.repeat(64);
/** The long note about GitHub links was dropped (#158); no page shows it. */
const MEANS = 'a commit id can’t change';

beforeEach(resetDatabase, 60_000);
afterAll(closePool);

async function submission(over: Partial<Submission> = {}) {
  const challenge = await makeChallenge('collatz');
  const alice = await makeTrader('alice');
  as.viewer = { account: alice, isAdmin: false };
  const [row] = await db
    .insert(submissions)
    .values({
      challengeId: challenge.id,
      verifierId: challenge.verifierId,
      accountId: alice.id,
      repoUrl: 'https://github.com/alice/proof',
      commit: COMMIT,
      sha256: '6'.repeat(64),
      bundleSha256: BUNDLE,
      params: {},
      status: 'rejected',
      createdAt: new Date('2026-11-02T10:00:00Z'),
      decidedAt: new Date('2026-11-02T10:05:00Z'),
      ...over,
    })
    .returning();
  return row;
}

const page = async (id: string) =>
  renderToStaticMarkup(await SubmissionPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) }));

describe('#148: a submission’s page', () => {
  it('I148: says verification uses our copy at the commit, taken when it was submitted, with its bundle hash', async () => {
    const html = await page((await submission()).id);
    expect(html).toContain('Our copy');
    expect(html).toContain('taken 2 Nov 2026');
    expect(html).toContain(`title="${BUNDLE}"`);
    expect(html).toContain('Verification uses qedmarket’s own copy of this repository at commit');
    expect(html).toContain('taken on 2 Nov 2026 when the proof was submitted');
    expect(html).toContain(BUNDLE);
    expect(html).not.toContain(MEANS);
  });

  it('I148: links the repository and the commit on GitHub as the original', async () => {
    const html = await page((await submission()).id);
    expect(html).toContain('alice/proof <a href="https://github.com/alice/proof"');
    expect(html).toMatch(
      new RegExp(
        `<a href="https://github.com/alice/proof/commit/${COMMIT}"[^>]*title="The original on GitHub. It may have changed or been deleted since.">original source ↗</a>`,
      ),
    );
  });

  it('I148: while it is being copied, and for one from before copies, says so', async () => {
    const copying = await page((await submission({ status: 'snapshotting', bundleSha256: null, decidedAt: null })).id);
    expect(copying).toContain('being taken');
    expect(copying).toContain('qedmarket is taking its own copy of this repository');

    await resetDatabase();
    const old = await page((await submission({ bundleSha256: null })).id);
    expect(old).toContain('none kept');
    expect(old).toContain('qedmarket kept no copy of this repository');
    expect(old).toContain('the submission is from before copies were kept');
    expect(old).not.toContain(MEANS);
  });
});

describe('#148: a verifier’s page', () => {
  it('I148: says its image is what runs, and links its repository as the original on GitHub', async () => {
    const { verifierId } = await makeChallenge('collatz');
    const { findVerifier } = await import('@/server/views');
    const v = await findVerifier(verifierId);
    const html = renderToStaticMarkup(await VerifierPage({ params: Promise.resolve({ slug: v!.slug }) }));
    expect(html).toContain('original source ↗');
    expect(html).toContain('title="The original on GitHub. It may have changed or been deleted since."');
    expect(html).toContain('What runs is the image, pinned by its digest. The repository is its source.');
    expect(html).not.toContain(MEANS);
    expect(html).toContain(v!.image);
  });
});
